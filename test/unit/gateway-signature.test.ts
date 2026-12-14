import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  GATEWAY_SIGNATURE_TOLERANCE_SECONDS,
  verifyGatewaySignature,
} from "../../src/webhooks/gateway-signature.js";

const secret = "gateway-webhook-secret";
const now = 1_800_000_000;
const body = Buffer.from('{"event":"call_ended","call":{"call_id":"call_1"}}');

function sign(timestamp: number, key = secret, raw: Uint8Array = body): string {
  const mac = createHmac("sha256", key).update(`${timestamp}.`).update(raw).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

describe("gateway webhook signature", () => {
  it("accepts the exact bytes the gateway signed", () => {
    expect(verifyGatewaySignature(body, secret, sign(now), now)).toBe(true);
    expect(verifyGatewaySignature(body, secret, sign(now - 300), now)).toBe(true);
    expect(verifyGatewaySignature(body, secret, sign(now + 300), now)).toBe(true);
  });

  it("rejects a modified body, a different secret and a re-serialized payload", () => {
    expect(verifyGatewaySignature(Buffer.from(`${body.toString()} `), secret, sign(now), now)).toBe(
      false,
    );
    expect(verifyGatewaySignature(body, "other-secret", sign(now), now)).toBe(false);
    expect(
      verifyGatewaySignature(
        Buffer.from('{ "event": "call_ended", "call": { "call_id": "call_1" } }'),
        secret,
        sign(now),
        now,
      ),
    ).toBe(false);
  });

  it("rejects anything outside the five-minute window in either direction", () => {
    const outside = GATEWAY_SIGNATURE_TOLERANCE_SECONDS + 1;
    expect(verifyGatewaySignature(body, secret, sign(now - outside), now)).toBe(false);
    expect(verifyGatewaySignature(body, secret, sign(now + outside), now)).toBe(false);
  });

  it("rejects malformed headers and an unset secret", () => {
    for (const header of [
      undefined,
      "",
      "v1=00",
      `t=${now}`,
      `t=${now},v1=00`,
      `t=${now},v1=${"g".repeat(64)}`,
      `t=abc,v1=${"0".repeat(64)}`,
      `t=${now},v1=${"0".repeat(64)}`,
    ]) {
      expect(verifyGatewaySignature(body, secret, header, now)).toBe(false);
    }
    expect(verifyGatewaySignature(body, "", sign(now), now)).toBe(false);
  });
});
