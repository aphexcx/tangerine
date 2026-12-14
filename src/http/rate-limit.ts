import type { MiddlewareHandler } from "hono";
import type { AuthEnv } from "./auth.js";

export function apiRateLimit(limit: number, windowSeconds: number): MiddlewareHandler<AuthEnv> {
  const windowMs = windowSeconds * 1000;
  const buckets = new Map<string, { count: number; expiresAt: number }>();
  let nextCleanup = 0;

  return async (c, next) => {
    const now = performance.now();
    if (now >= nextCleanup) {
      for (const [key, bucket] of buckets) {
        if (bucket.expiresAt <= now) buckets.delete(key);
      }
      nextCleanup = now + windowMs;
    }
    const key = c.get("apiKeyId");
    let bucket = buckets.get(key);
    if (!bucket || bucket.expiresAt <= now) {
      bucket = { count: 0, expiresAt: now + windowMs };
      buckets.set(key, bucket);
    }
    if (bucket.count >= limit) {
      c.header("Retry-After", String(Math.max(1, Math.ceil((bucket.expiresAt - now) / 1000))));
      if (c.req.path === "/v1/lines" || c.req.path.startsWith("/v1/lines/")) {
        return c.json(
          {
            error: {
              code: "rate_limited",
              message: "API rate limit exceeded",
              requestId: c.get("requestId"),
            },
          },
          429,
        );
      }
      return c.json({ error: { code: "rate_limited", message: "API rate limit exceeded" } }, 429);
    }
    bucket.count++;
    await next();
  };
}
