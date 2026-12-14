import { logs } from "@opentelemetry/api";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import { describe, expect, it } from "vitest";
import { loadTelemetryConfig, startTelemetry } from "../../src/telemetry/index.js";
import { recordUsage } from "../../src/telemetry/usage.js";

describe("a telemetry configuration with nothing configured", () => {
  it("is off, and only an endpoint turns export on", () => {
    const config = loadTelemetryConfig({});
    expect(config.enabled).toBe(false);
    expect(config.prometheusEnabled).toBe(false);
    expect(config.endpoint).toBeNull();
    expect(config.salt).toBeNull();
    expect(config.warnings).toEqual([]);
  });

  it("turns a malformed endpoint into a warning and stays off", () => {
    const config = loadTelemetryConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "localhost:4318" });
    expect(config.enabled).toBe(false);
    expect(config.endpoint).toBeNull();
    expect(config.warnings).toEqual([
      "OTEL_EXPORTER_OTLP_ENDPOINT is not an http(s) URL; export stays off",
    ]);
  });

  it("keeps the OTLP header names and never their values", () => {
    const config = loadTelemetryConfig({
      OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer secret-token, x-scope = acme-scope",
    });
    expect(config.headerNames).toEqual(["Authorization", "x-scope"]);
    expect(JSON.stringify(config)).not.toContain("secret-token");
    expect(JSON.stringify(config)).not.toContain("acme-scope");
  });

  it("hands a misconfiguration back as warnings from startTelemetry instead of throwing", async () => {
    const telemetry = startTelemetry(
      loadTelemetryConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "not a url" }),
    );
    expect(telemetry.enabled).toBe(false);
    expect(telemetry.warnings).toEqual([
      "OTEL_EXPORTER_OTLP_ENDPOINT is not a URL; export stays off",
    ]);
    await telemetry.shutdown();
  });

  it("starts no SDK and emits no usage record", async () => {
    const telemetry = startTelemetry(loadTelemetryConfig({}));
    expect(telemetry.enabled).toBe(false);
    expect(telemetry.logSink).toBeUndefined();
    expect(telemetry.prometheus).toBeNull();
    await telemetry.shutdown();

    const exporter = new InMemoryLogRecordExporter();
    const provider = new LoggerProvider({
      processors: [new SimpleLogRecordProcessor({ exporter })],
    });
    expect(logs.setGlobalLoggerProvider(provider)).toBe(true);
    try {
      recordUsage("tangerine.call.started", { channel: "voice", provider: "twilio" });
      await provider.forceFlush();
      expect(exporter.getFinishedLogRecords()).toEqual([]);
    } finally {
      logs.disable();
      await provider.shutdown();
    }
  });
});
