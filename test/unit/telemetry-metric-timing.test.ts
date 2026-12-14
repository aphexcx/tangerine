import { diag } from "@opentelemetry/api";
import { afterEach, describe, expect, it, vi } from "vitest";

const captured = vi.hoisted(() => ({
  timings: [] as Record<string, unknown>[],
  warnings: [] as string[],
}));

vi.mock("@opentelemetry/sdk-metrics", () => ({
  PeriodicExportingMetricReader: class {
    constructor(options: Record<string, unknown>) {
      captured.timings.push(options);
    }
  },
}));
vi.mock("@opentelemetry/sdk-node", async () => {
  const { diag, DiagLogLevel } = await import("@opentelemetry/api");
  return {
    startNodeSDK: () => {
      diag.setLogger(
        {
          error: () => {},
          warn: (message) => captured.warnings.push(message),
          info: () => {},
          debug: () => {},
          verbose: () => {},
        },
        DiagLogLevel.INFO,
      );
      return { shutdown: async () => {} };
    },
  };
});

import { loadTelemetryConfig, startTelemetry } from "../../src/telemetry/index.js";

const originalInterval = process.env.OTEL_METRIC_EXPORT_INTERVAL;
const originalTimeout = process.env.OTEL_METRIC_EXPORT_TIMEOUT;

function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  setEnv("OTEL_METRIC_EXPORT_INTERVAL", originalInterval);
  setEnv("OTEL_METRIC_EXPORT_TIMEOUT", originalTimeout);
  captured.timings.length = 0;
  captured.warnings.length = 0;
  diag.disable();
  vi.restoreAllMocks();
});

describe("hosted periodic metric reader timing", () => {
  it.each([
    [undefined, undefined, 60_000, 30_000],
    ["2000", "500", 2000, 500],
    ["1000", undefined, 1000, 1000],
    ["1000", "2000", 1000, 1000],
    [undefined, "90000", 60_000, 60_000],
    ["0", "-1", 60_000, 30_000],
    ["invalid", " ", 60_000, 30_000],
    [" 1e3 ", "250.5", 1000, 250.5],
  ])(
    "uses SDK timing for interval %s and timeout %s",
    (interval, timeout, expectedInterval, expectedTimeout) => {
      setEnv("OTEL_METRIC_EXPORT_INTERVAL", interval);
      setEnv("OTEL_METRIC_EXPORT_TIMEOUT", timeout);
      startTelemetry(
        loadTelemetryConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" }),
        { version: "test", commit: "" },
        null,
        { headersProvider: async () => ({}) },
      );
      expect(captured.timings).toHaveLength(1);
      expect(captured.timings[0]).toMatchObject({
        exportIntervalMillis: expectedInterval,
        exportTimeoutMillis: expectedTimeout,
      });
    },
  );

  it("leaves the environment-only SDK path in charge of its reader", () => {
    startTelemetry(loadTelemetryConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" }));
    expect(captured.timings).toHaveLength(0);
  });

  it("reports invalid settings and explicitly conflicting timings without logging raw input", () => {
    diag.disable();
    setEnv("OTEL_METRIC_EXPORT_INTERVAL", "invalid-sensitive-value");
    setEnv("OTEL_METRIC_EXPORT_TIMEOUT", "-1");
    const config = loadTelemetryConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" });
    startTelemetry(config, undefined, null, { headersProvider: async () => ({}) });
    expect(captured.warnings).toHaveLength(2);
    expect(JSON.stringify(captured.warnings)).not.toContain("invalid-sensitive-value");
    captured.warnings.length = 0;
    diag.disable();
    setEnv("OTEL_METRIC_EXPORT_INTERVAL", "100");
    setEnv("OTEL_METRIC_EXPORT_TIMEOUT", "200");
    startTelemetry(config, undefined, null, { headersProvider: async () => ({}) });
    expect(captured.warnings).toHaveLength(1);
  });
});
