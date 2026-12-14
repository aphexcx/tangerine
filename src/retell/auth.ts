import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export function verifyRetellSignature(
  raw: Uint8Array,
  key: string,
  signature: string | undefined,
  now = Date.now(),
): boolean {
  if (!key || !signature) return false;
  const match = /^v=(\d{1,16}),d=([a-fA-F0-9]{64})$/.exec(signature);
  if (!match?.[1] || !match[2]) return false;
  const timestamp = Number(match[1]);
  if (!Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > 300_000) return false;
  const expected = createHmac("sha256", key).update(raw).update(match[1]).digest();
  return timingSafeEqual(expected, Buffer.from(match[2], "hex"));
}

const sha256 = (value: string) => createHash("sha256").update(value).digest();

export function verifySocketSecret(expected: string, actual: string): boolean {
  const matches = timingSafeEqual(sha256(actual), sha256(expected));
  return matches && Buffer.byteLength(expected) >= 32;
}

export function verifySocketSecrets(current: string, previous: string, actual: string): boolean {
  const matchesCurrent = verifySocketSecret(current, actual);
  const matchesPrevious = verifySocketSecret(previous, actual);
  return matchesCurrent || matchesPrevious;
}
