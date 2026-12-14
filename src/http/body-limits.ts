import type { Context, MiddlewareHandler } from "hono";
import type { ApiErrorBody } from "./errors.js";

export const API_BODY_LIMIT_BYTES = 2_097_152;
export const BODY_TIMEOUT_MS = 10_000;

export const BODY_LIMITS = [
  { path: "/v1/*", maxBytes: API_BODY_LIMIT_BYTES },
  { path: "/mcp", maxBytes: API_BODY_LIMIT_BYTES },
  { path: "/retell/webhook", maxBytes: 2_097_152 },
  { path: "/widget/*", maxBytes: 65_536 },
  { path: "/sms/*", maxBytes: 262_144 },
  { path: "/twilio/*", maxBytes: 262_144 },
  { path: "/internal/*", maxBytes: 1_048_576 },
] as const;

function refuse(c: Context, status: 408 | 413, code: string, message: string): Response {
  const body: ApiErrorBody = { error: { code, message } };
  return c.json(body, status, { connection: "close" });
}

const payloadTooLarge = (c: Context, maxBytes: number) =>
  refuse(c, 413, "payload_too_large", `request body exceeds ${maxBytes} bytes`);

export function limitBody(maxBytes: number): MiddlewareHandler {
  return async (c, next) => {
    const source = c.req.raw.body;
    if (!source) return next();
    const declared = c.req.header("content-length");
    if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
      return payloadTooLarge(c, maxBytes);
    }
    if (declared !== undefined) return next();
    const reader = source.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stalled = new Promise<"stalled">((resolve) => {
      timer = setTimeout(() => resolve("stalled"), BODY_TIMEOUT_MS);
    });
    try {
      while (true) {
        const part = await Promise.race([reader.read(), stalled]);
        if (part === "stalled") return refuse(c, 408, "request_timeout", "request body timeout");
        if (part.done) break;
        size += part.value.byteLength;
        if (size > maxBytes) return payloadTooLarge(c, maxBytes);
        chunks.push(part.value);
      }
    } finally {
      clearTimeout(timer);
    }
    c.req.raw = new Request(c.req.raw, { body: Buffer.concat(chunks) });
    return next();
  };
}

export function limitBodies(app: { use(path: string, handler: MiddlewareHandler): unknown }): void {
  for (const { path, maxBytes } of BODY_LIMITS) app.use(path, limitBody(maxBytes));
}
