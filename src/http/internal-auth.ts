import { createHash, timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import type { ApiErrorBody } from "./errors.js";

function bearer(header: string | undefined): string | null {
  if (!header) return null;
  const [scheme, token, ...rest] = header.trim().split(/\s+/);
  if (!scheme || !token || rest.length > 0 || scheme.toLowerCase() !== "bearer") return null;
  return token;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest();

export function internalAuth(token: string): MiddlewareHandler {
  const expected = sha256(token);
  return async (c, next) => {
    const presented = bearer(c.req.header("authorization"));
    const matches = timingSafeEqual(sha256(presented ?? ""), expected);
    if (!matches || token.length === 0 || presented === null) {
      const body: ApiErrorBody = {
        error: { code: "unauthorized", message: "missing or invalid internal token" },
      };
      return c.json(body, 401);
    }
    await next();
  };
}
