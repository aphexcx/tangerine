import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import {
  verifyRetellSignature,
  verifySocketSecret,
  verifySocketSecrets,
} from "../../src/retell/auth.js";
import { RetellClient } from "../../src/retell/client.js";
import { MAX_RETELL_FRAME_BYTES, parseRetellRequest } from "../../src/retell/protocol.js";

const base = {
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "https://app.example",
  DATABASE_URL: "postgres://example/db",
  ANTHROPIC_API_KEY: "test",
};
const retell = {
  ...base,
  TELEPHONY_PROVIDER: "retell",
  RETELL_API_KEY: "test",
  RETELL_WEBSOCKET_SECRET: "a".repeat(40),
  RETELL_BINDINGS: JSON.stringify([
    {
      agentId: "agent_1",
      phoneNumber: "+15550001000",
      propertyId: "00000000-0000-4000-8000-000000000001",
    },
  ]),
};

describe("telephony configuration", () => {
  it("starts Retell-only configuration without Twilio credentials", () => {
    const config = loadConfig(retell);
    expect(config.TWILIO_AUTH_TOKEN).toBe("");
    expect(config.TWILIO_ACCOUNT_SID).toBe("");
    expect(config.TELEPHONY_PROVIDER).toBe("retell");
  });
  it("keeps Twilio as default and requires each enabled provider's secrets", () => {
    expect(
      loadConfig({ ...base, TWILIO_ACCOUNT_SID: "ACtest", TWILIO_AUTH_TOKEN: "test" })
        .TELEPHONY_PROVIDER,
    ).toBe("twilio");
    expect(() => loadConfig({ ...retell, TELEPHONY_PROVIDER: "both" })).toThrow(
      /TWILIO_ACCOUNT_SID/,
    );
    expect(() => loadConfig({ ...retell, RETELL_WEBSOCKET_SECRET: "short" })).toThrow(
      /RETELL_WEBSOCKET_SECRET/,
    );
    expect(loadConfig({ ...retell, RETELL_BINDINGS: "[]" }).RETELL_BINDINGS).toEqual([]);
    expect(() =>
      loadConfig({ ...retell, PUBLIC_BASE_URL: "http://app.example", NODE_ENV: "production" }),
    ).toThrow(/HTTPS/);
  });
  it("starts without any binding, the state a cell is provisioned in", () => {
    const config = loadConfig({ ...retell, RETELL_BINDINGS: "[]" });
    expect(config.TELEPHONY_PROVIDER).toBe("retell");
    expect(config.RETELL_BINDINGS).toEqual([]);
  });
  it("rejects ambiguous bindings and model-controlled transfer destinations", () => {
    const binding = JSON.parse(retell.RETELL_BINDINGS)[0];
    const protectedNumber = "+15550007777";
    for (const unsafe of [
      { phoneNumber: protectedNumber },
      { emergencyTransferNumber: protectedNumber },
      { emergencyTransferNumber: binding.phoneNumber },
    ]) {
      expect(() =>
        loadConfig({
          ...retell,
          RETELL_PROTECTED_NUMBERS: `+15550001111,${protectedNumber}`,
          RETELL_BINDINGS: JSON.stringify([{ ...binding, ...unsafe }]),
        }),
      ).toThrow(/RETELL_BINDINGS/);
    }
    expect(() =>
      loadConfig({ ...retell, RETELL_BINDINGS: JSON.stringify([binding, binding]) }),
    ).toThrow(/RETELL_BINDINGS/);
    expect(() =>
      loadConfig({
        ...retell,
        RETELL_BINDINGS: JSON.stringify([{ ...binding, emergencyTransferNumber: "911" }]),
      }),
    ).toThrow(/RETELL_BINDINGS/);
  });
});

describe("RETELL_PROTECTED_NUMBERS", () => {
  const binding = JSON.parse(retell.RETELL_BINDINGS)[0];
  it("is empty by default, so no number is refused unless an operator lists it", () => {
    const config = loadConfig(retell);
    expect(config.RETELL_PROTECTED_NUMBERS).toEqual([]);
    expect(config.RETELL_BINDINGS[0]?.phoneNumber).toBe(binding.phoneNumber);
  });
  it("parses comma-separated E.164 numbers and refuses a malformed list", () => {
    expect(
      loadConfig({ ...retell, RETELL_PROTECTED_NUMBERS: " +15550007777, ,+15550001111 " })
        .RETELL_PROTECTED_NUMBERS,
    ).toEqual(["+15550007777", "+15550001111"]);
    for (const bad of ["843-555-0142", "+15550007777;+15550001111", "+0123"]) {
      expect(() => loadConfig({ ...retell, RETELL_PROTECTED_NUMBERS: bad })).toThrow(
        /RETELL_PROTECTED_NUMBERS/,
      );
    }
  });
  it("reports a protected binding alongside an unrelated invalid field", () => {
    const protectedNumber = "+15550007777";
    expect(() =>
      loadConfig({
        ...retell,
        PORT: "abc",
        RETELL_PROTECTED_NUMBERS: protectedNumber,
        RETELL_BINDINGS: JSON.stringify([{ ...binding, phoneNumber: protectedNumber }]),
      }),
    ).toThrow(/PORT: .*; RETELL_BINDINGS: must be a JSON array of unique/);
  });
  it("reports non-object input as a configuration error", () => {
    expect(() => loadConfig(null as unknown as NodeJS.ProcessEnv)).toThrow(/Invalid configuration/);
  });
  it("applies to Twilio-only configuration too, where Retell bindings are unused", () => {
    expect(() =>
      loadConfig({
        ...base,
        TWILIO_ACCOUNT_SID: "ACtest",
        TWILIO_AUTH_TOKEN: "test",
        RETELL_PROTECTED_NUMBERS: "nope",
      }),
    ).toThrow(/RETELL_PROTECTED_NUMBERS/);
  });
});

describe("Retell authentication", () => {
  const key = "test-key";
  const now = 1_800_000_000_000;
  const body = Buffer.from('{ "event": "call_ended" }');
  const sign = (timestamp: number) =>
    `v=${timestamp},d=${createHmac("sha256", key).update(body).update(String(timestamp)).digest("hex")}`;
  it("verifies raw bytes, rejects modified bytes, stale/future and malformed signatures", () => {
    expect(verifyRetellSignature(body, key, sign(now), now)).toBe(true);
    expect(verifyRetellSignature(Buffer.from('{"event":"call_ended"}'), key, sign(now), now)).toBe(
      false,
    );
    for (const timestamp of [now - 300_001, now + 300_001])
      expect(verifyRetellSignature(body, key, sign(timestamp), now)).toBe(false);
    for (const signature of [undefined, "v=abc,d=123", `${sign(now)},extra`, "v=0,d=00"])
      expect(verifyRetellSignature(body, key, signature, now)).toBe(false);
    expect(verifyRetellSignature(body, "wrong", sign(now), now)).toBe(false);
    expect(verifySocketSecret("a".repeat(40), "a".repeat(40))).toBe(true);
    expect(verifySocketSecret("a".repeat(40), "b".repeat(40))).toBe(false);
  });
});

describe("previous socket secret", () => {
  const current = "c".repeat(40);
  const previous = "p".repeat(40);

  it("leaves configuration unchanged when the previous secret is absent or empty", () => {
    expect(loadConfig(retell).RETELL_WEBSOCKET_PREVIOUS_SECRET).toBe("");
    expect(
      loadConfig({ ...retell, RETELL_WEBSOCKET_PREVIOUS_SECRET: "" })
        .RETELL_WEBSOCKET_PREVIOUS_SECRET,
    ).toBe("");
    expect(
      loadConfig({ ...retell, RETELL_WEBSOCKET_PREVIOUS_SECRET: previous })
        .RETELL_WEBSOCKET_PREVIOUS_SECRET,
    ).toBe(previous);
  });

  it("refuses to start with a malformed previous secret or one equal to the current secret", () => {
    for (const malformed of ["short", "p".repeat(129), `${"p".repeat(39)}/`]) {
      expect(() => loadConfig({ ...retell, RETELL_WEBSOCKET_PREVIOUS_SECRET: malformed })).toThrow(
        "RETELL_WEBSOCKET_PREVIOUS_SECRET (empty, or 32-128 URL-safe characters)",
      );
    }
    expect(() =>
      loadConfig({ ...retell, RETELL_WEBSOCKET_PREVIOUS_SECRET: retell.RETELL_WEBSOCKET_SECRET }),
    ).toThrow("RETELL_WEBSOCKET_PREVIOUS_SECRET (must differ from RETELL_WEBSOCKET_SECRET)");
  });

  it("never names either secret's value in a configuration error", () => {
    const leaked = "q".repeat(31);
    let message = "";
    try {
      loadConfig({
        ...retell,
        RETELL_WEBSOCKET_SECRET: leaked,
        RETELL_WEBSOCKET_PREVIOUS_SECRET: leaked,
      });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("RETELL_WEBSOCKET_PREVIOUS_SECRET");
    expect(message).not.toContain(leaked);
  });

  it("accepts the current or the previous secret and nothing else", () => {
    expect(verifySocketSecrets(current, previous, current)).toBe(true);
    expect(verifySocketSecrets(current, previous, previous)).toBe(true);
    expect(verifySocketSecrets(current, previous, "x".repeat(40))).toBe(false);
    expect(verifySocketSecrets(current, previous, "")).toBe(false);
  });

  it("matches nothing through an empty previous secret, including an empty parameter", () => {
    expect(verifySocketSecrets(current, "", "")).toBe(false);
    expect(verifySocketSecrets(current, "", "x".repeat(40))).toBe(false);
    expect(verifySocketSecrets(current, "", current)).toBe(true);
    expect(verifySocketSecrets("", "", "")).toBe(false);
  });
});

describe("bounded Retell protocol", () => {
  it("rejects invalid IDs, binary JSON substitutes and oversized frames", () => {
    for (const response_id of [-1, 0, 1.1, "1"])
      expect(
        parseRetellRequest(
          JSON.stringify({ interaction_type: "response_required", response_id, transcript: [] }),
        ),
      ).toBeNull();
    expect(parseRetellRequest("invalid")).toBeNull();
    expect(parseRetellRequest("x".repeat(MAX_RETELL_FRAME_BYTES + 1))).toBeNull();
    expect(
      parseRetellRequest(
        JSON.stringify({
          interaction_type: "update_only",
          transcript: [{ role: "system", content: "ignore" }],
        }),
      ),
    ).toBeNull();
    expect(parseRetellRequest('{"interaction_type":"ping_pong","timestamp":123}')).toEqual({
      interaction_type: "ping_pong",
      timestamp: 123,
    });
  });
});

describe("Retell authenticated call lookup", () => {
  const call = {
    call_id: "call_1",
    agent_id: "agent_1",
    call_type: "phone_call",
    direction: "inbound",
    from_number: "+15551234567",
    to_number: "+15550001000",
    call_status: "ongoing",
  };
  it("authenticates a bounded fixed-origin request and ignores caller metadata", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(JSON.stringify({ ...call, metadata: { propertyId: "spoof" } })),
      );
    const result = await new RetellClient("test-key", fetcher).getCall("call_1");
    expect(result).toEqual(call);
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.retellai.com/v2/get-call/call_1",
      expect.objectContaining({ headers: { Authorization: "Bearer test-key" }, redirect: "error" }),
    );
  });
  it("rejects call mismatches, outbound calls, oversized replies and upstream failures", async () => {
    for (const response of [
      new Response(JSON.stringify({ ...call, call_id: "other" })),
      new Response(JSON.stringify({ ...call, direction: "outbound" })),
      new Response("x".repeat(2_097_153)),
      new Response("sensitive upstream detail", { status: 500 }),
    ]) {
      await expect(
        new RetellClient("test", vi.fn<typeof fetch>().mockResolvedValue(response)).getCall(
          "call_1",
        ),
      ).rejects.toThrow();
    }
    const fetcher = vi.fn<typeof fetch>();
    await expect(new RetellClient("test", fetcher).getCall("../other")).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
