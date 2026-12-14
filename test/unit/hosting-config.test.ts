import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createRetellClient } from "../../src/retell/client.js";

const base = {
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "https://tangerine.example.test",
  DATABASE_URL: "postgres://unused/unused",
  ANTHROPIC_API_KEY: "test",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test",
};

const retell = {
  ...base,
  TELEPHONY_PROVIDER: "retell",
  RETELL_API_KEY: "account-key",
  RETELL_WEBSOCKET_SECRET: "a".repeat(40),
  RETELL_BINDINGS: JSON.stringify([
    {
      agentId: "agent_1",
      phoneNumber: "+15550001000",
      propertyId: "00000000-0000-4000-8000-000000000001",
    },
  ]),
};

const gateway = {
  ...retell,
  RETELL_API_KEY: "",
  RETELL_AUTH_MODE: "gateway",
  RETELL_GATEWAY_TOKEN: "gateway-token",
  WEBHOOK_TRUST_MODE: "gateway",
  RETELL_GATEWAY_WEBHOOK_SECRET: "gateway-webhook-secret",
};

const call = {
  call_id: "call_1",
  agent_id: "agent_1",
  call_type: "phone_call",
  direction: "inbound",
  from_number: "+15551234567",
  to_number: "+15550001000",
  call_status: "ongoing",
};

afterEach(() => vi.unstubAllGlobals());

describe("hosting configuration", () => {
  it("defaults to account auth, the provider's own webhook signature and an active service", () => {
    const config = loadConfig(retell);
    expect(config.RETELL_AUTH_MODE).toBe("account");
    expect(config.WEBHOOK_TRUST_MODE).toBe("retell");
    expect(config.RETELL_BASE_URL).toBe("https://api.retellai.com");
    expect(config.RETELL_GATEWAY_TOKEN).toBe("");
    expect(config.RETELL_GATEWAY_WEBHOOK_SECRET).toBe("");
    expect(config.SERVICE_STATE).toBe("active");
    expect(config.INTERNAL_API_TOKEN).toBe("");
    expect(config.GIT_COMMIT).toBe("");
    expect(config.BUILT_AT).toBe("");
  });

  it("strips a trailing slash from the base URL override", () => {
    expect(
      loadConfig({ ...retell, RETELL_BASE_URL: "https://gateway.example/retell//" })
        .RETELL_BASE_URL,
    ).toBe("https://gateway.example/retell");
  });

  it("fails fast when gateway auth has no token", () => {
    expect(() => loadConfig({ ...retell, RETELL_AUTH_MODE: "gateway" })).toThrow(
      /RETELL_GATEWAY_TOKEN/,
    );
  });

  it("fails fast when gateway trust has no webhook secret", () => {
    expect(() => loadConfig({ ...retell, WEBHOOK_TRUST_MODE: "gateway" })).toThrow(
      /RETELL_GATEWAY_WEBHOOK_SECRET/,
    );
  });

  it("lets a Retell-only cell run without the account key when both modes are gateway", () => {
    const config = loadConfig(gateway);
    expect(config.RETELL_API_KEY).toBe("");
    expect(config.RETELL_AUTH_MODE).toBe("gateway");
  });

  it("still requires the account key when only REST auth is gateway", () => {
    expect(() =>
      loadConfig({ ...gateway, RETELL_API_KEY: "", WEBHOOK_TRUST_MODE: "retell" }),
    ).toThrow(/RETELL_API_KEY/);
  });

  it("requires a separate SMS gateway secret when gateway trust meets enabled SMS", () => {
    const sms = { ...gateway, SMS_ENABLED: "true", TELNYX_API_KEY: "key" };
    expect(() => loadConfig(sms)).toThrow(/SMS_GATEWAY_WEBHOOK_SECRET/);
    const config = loadConfig({ ...sms, SMS_GATEWAY_WEBHOOK_SECRET: "sms-secret" });
    expect(config.SMS_GATEWAY_WEBHOOK_SECRET).toBe("sms-secret");
    expect(config.RETELL_GATEWAY_WEBHOOK_SECRET).toBe("gateway-webhook-secret");
  });

  it("rejects an unknown service state", () => {
    expect(() => loadConfig({ ...retell, SERVICE_STATE: "paused" })).toThrow(/SERVICE_STATE/);
  });
});

describe("Retell client credentials", () => {
  it("sends the account key to the default URL in account mode", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(call)));
    vi.stubGlobal("fetch", fetcher);
    await createRetellClient(loadConfig(retell)).getCall("call_1");
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.retellai.com/v2/get-call/call_1",
      expect.objectContaining({ headers: { Authorization: "Bearer account-key" } }),
    );
  });

  it("sends the gateway token to the configured base URL in gateway mode", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(call)));
    vi.stubGlobal("fetch", fetcher);
    await createRetellClient(
      loadConfig({ ...gateway, RETELL_BASE_URL: "https://gateway.example/retell/" }),
    ).getCall("call_1");
    expect(fetcher).toHaveBeenCalledWith(
      "https://gateway.example/retell/v2/get-call/call_1",
      expect.objectContaining({ headers: { Authorization: "Bearer gateway-token" } }),
    );
  });

  it("reads a refreshed gateway token on the next request in gateway mode", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response(JSON.stringify(call)));
    vi.stubGlobal("fetch", fetcher);
    let token = "first-token";
    const client = createRetellClient(loadConfig(gateway), () => token);
    await client.getCall("call_1");
    token = "refreshed-token";
    await client.getCall("call_1");
    expect(fetcher.mock.calls.map(([, init]) => init?.headers)).toEqual([
      { Authorization: "Bearer first-token" },
      { Authorization: "Bearer refreshed-token" },
    ]);
  });
});
