/**
 * The headers factory is only for a deployment that will actually hold a telemetry token, and that is
 * the gateway refresh configuration and nothing else. This is the composition-root seam: if the
 * factory were passed unconditionally, a self-hoster who set `OTEL_EXPORTER_OTLP_ENDPOINT` would
 * silently leave the SDK's own exporters, and with them `OTEL_EXPORTER_OTLP_PROTOCOL`, the per-signal
 * endpoint variables and the environment header handling.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { telemetryOptions } from "../../src/telemetry/options.js";

const base = {
  PUBLIC_BASE_URL: "https://x.example/",
  DATABASE_URL: "postgres://u:p@h/db",
  ANTHROPIC_API_KEY: "k",
  TWILIO_ACCOUNT_SID: "AC1",
  TWILIO_AUTH_TOKEN: "t",
};

const REFRESH_URL = "https://control.example.test/api/gateway/token";

describe("telemetryOptions", () => {
  it("gives a self-hoster no factory, so startTelemetry keeps the SDK's OTLP path", () => {
    const config = loadConfig(base);
    expect(config.RETELL_AUTH_MODE).toBe("account");
    expect(telemetryOptions(config, () => "telemetry-token")).toEqual({});
  });

  it("gives gateway mode without a refresh endpoint no factory either", () => {
    const config = loadConfig({
      ...base,
      RETELL_AUTH_MODE: "gateway",
      RETELL_GATEWAY_TOKEN: "boot",
    });
    expect(telemetryOptions(config, () => "telemetry-token")).toEqual({});
  });

  it("gives a refreshed cell a factory that reads the current token on every call", async () => {
    const config = loadConfig({
      ...base,
      RETELL_AUTH_MODE: "gateway",
      RETELL_GATEWAY_TOKEN: "boot",
      RETELL_GATEWAY_TOKEN_REFRESH_URL: REFRESH_URL,
    });
    let token: string | null = null;
    const options = telemetryOptions(config, () => token);
    const headersProvider = options.headersProvider;
    if (!headersProvider)
      throw new Error("a cell the control plane refreshes must take the factory");

    await expect(headersProvider()).resolves.toEqual({});
    token = "telemetry-token";
    await expect(headersProvider()).resolves.toEqual({
      Authorization: "Bearer telemetry-token",
    });
    token = "rotated";
    await expect(headersProvider()).resolves.toEqual({ Authorization: "Bearer rotated" });
  });
});
