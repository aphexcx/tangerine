import { createHmac, timingSafeEqual } from "node:crypto";

export const GATEWAY_SIGNATURE_HEADER = "x-tangerine-gateway-signature";

export const GATEWAY_SIGNATURE_TOLERANCE_SECONDS = 300;

const HEX_SHA256 = /^[0-9a-f]{64}$/i;

export function verifyGatewaySignature(
  raw: Uint8Array,
  secret: string,
  header: string | undefined,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!secret || !header) return false;
  const parts = Object.fromEntries(
    header.split(",").map((pair) => {
      const [key, value] = pair.split("=");
      return [key?.trim(), value?.trim()];
    }),
  ) as Record<string, string | undefined>;
  const timestamp = Number(parts.t);
  const signature = parts.v1;
  if (!Number.isSafeInteger(timestamp) || !signature) return false;
  if (Math.abs(nowSeconds - timestamp) > GATEWAY_SIGNATURE_TOLERANCE_SECONDS) return false;
  if (!HEX_SHA256.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}
