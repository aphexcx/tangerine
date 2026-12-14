import { createHmac, timingSafeEqual } from "node:crypto";

export function mintRelayToken(secret: string, callId: string, callSid: string): string {
  return createHmac("sha256", secret).update(`${callId}\n${callSid}`).digest("base64url");
}

export function verifyRelayToken(
  secret: string,
  callId: string,
  callSid: string,
  token: string | undefined,
): boolean {
  if (!token) return false;
  const expected = Buffer.from(mintRelayToken(secret, callId, callSid));
  const given = Buffer.from(token);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
