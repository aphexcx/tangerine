import { describe, expect, it } from "vitest";
import { signPayload, verifySignature } from "../../src/webhooks/sign.js";

describe("webhook signatures", () => {
  const secret = "whsec_test";
  const body = JSON.stringify({ id: "evt_1", type: "call.triaged" });

  it("round-trips", () => {
    const header = signPayload(secret, body, 1_700_000_000);
    expect(header).toMatch(/^t=1700000000,v1=[0-9a-f]{64}$/);
    expect(verifySignature(secret, body, header, 1_700_000_010)).toBe(true);
  });

  it("rejects a tampered body", () => {
    const header = signPayload(secret, body, 1_700_000_000);
    expect(verifySignature(secret, `${body} `, header, 1_700_000_010)).toBe(false);
  });

  it("rejects the wrong secret", () => {
    const header = signPayload(secret, body, 1_700_000_000);
    expect(verifySignature("other", body, header, 1_700_000_010)).toBe(false);
  });

  it("rejects stale timestamps", () => {
    const header = signPayload(secret, body, 1_700_000_000);
    expect(verifySignature(secret, body, header, 1_700_000_000 + 301)).toBe(false);
    expect(verifySignature(secret, body, header, 1_700_000_000 - 301)).toBe(false);
  });

  it("rejects malformed headers without throwing", () => {
    expect(verifySignature(secret, body, "", 1)).toBe(false);
    expect(verifySignature(secret, body, "t=abc,v1=zz", 1)).toBe(false);
    expect(verifySignature(secret, body, "t=1,v1=00", 1)).toBe(false);
  });

  it("returns false for a non-hex v1 of the right length instead of throwing", () => {
    const now = 1_700_000_000;
    expect(verifySignature(secret, body, `t=${now},v1=${"g".repeat(64)}`, now)).toBe(false);
    expect(verifySignature(secret, body, `t=${now},v1=${"0".repeat(63)}g`, now)).toBe(false);
    expect(verifySignature(secret, body, `t=${now},v1=zz${"0".repeat(62)}`, now)).toBe(false);
  });
});
