import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthEnv } from "../../src/http/auth.js";
import { apiRateLimit } from "../../src/http/rate-limit.js";

afterEach(() => vi.restoreAllMocks());

describe("API key rate limit", () => {
  it("shares a budget across routes while isolating keys and resets after the window", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const app = new Hono<AuthEnv>();
    const limiter = apiRateLimit(2, 60);
    app.use("*", async (c, next) => {
      c.set("apiKeyId", c.req.header("x-key") ?? "one");
      await next();
    });
    app.use("*", limiter);
    app.all("*", (c) => c.text("ok"));

    expect((await app.request("/v1/organization")).status).toBe(200);
    expect((await app.request("/mcp", { method: "POST" })).status).toBe(200);
    const blocked = await app.request("/v1/organization");
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("60");
    expect((await app.request("/mcp", { headers: { "x-key": "two" } })).status).toBe(200);
    now = 60_000;
    expect((await app.request("/mcp")).status).toBe(200);
  });
});
