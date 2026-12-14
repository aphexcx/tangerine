import { createHash } from "node:crypto";
import { type Env, Hono, type MiddlewareHandler } from "hono";
import { describe, expect, it, vi } from "vitest";

const compared = vi.hoisted(() => ({ calls: [] as [Buffer, Buffer][] }));

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    timingSafeEqual: (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => {
      compared.calls.push([Buffer.from(a as Uint8Array), Buffer.from(b as Uint8Array)]);
      return actual.timingSafeEqual(a, b);
    },
  };
});

const { apiKeyAuth, hashApiKey } = await import("../../src/http/auth.js");
const { internalAuth } = await import("../../src/http/internal-auth.js");
const { verifySocketSecrets } = await import("../../src/retell/auth.js");

function guarded<E extends Env>(middleware: MiddlewareHandler<E>) {
  const app = new Hono<E>();
  app.use("*", middleware);
  app.get("/", (c) => c.text("ok"));
  return (authorization?: string) =>
    app.request("/", authorization === undefined ? {} : { headers: { authorization } });
}

describe("internal token", () => {
  it("rejects every request when the configured token is empty", async () => {
    const send = guarded(internalAuth(""));
    for (const authorization of [undefined, "", "Bearer", "Bearer x", "Bearer internal-token"]) {
      expect((await send(authorization)).status).toBe(401);
    }
  });

  it.each(["internal-tokex", "short", "internal-token-that-is-longer", ""])(
    "compares the SHA-256 digests of %j and the configured token in constant time",
    async (presented) => {
      const send = guarded(internalAuth("internal-token"));
      compared.calls.length = 0;
      expect((await send(`Bearer ${presented}`)).status).toBe(401);
      const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
      expect(compared.calls.map(([a, b]) => [a.toString("hex"), b.toString("hex")])).toEqual([
        [sha256(presented), sha256("internal-token")],
      ]);
    },
  );

  it("accepts the configured token", async () => {
    const send = guarded(internalAuth("internal-token"));
    expect((await send("Bearer internal-token")).status).toBe(200);
  });
});

describe("API key", () => {
  it("compares the stored hash of the presented key in constant time", async () => {
    const key = "tg_live_constant-time-check";
    const lookups: unknown[] = [];
    const db = {
      query: {
        apiKeys: {
          findFirst: async (query: unknown) => {
            lookups.push(query);
            return {
              id: "key-1",
              orgId: "org-1",
              keyHash: hashApiKey(key),
              scopes: ["read"],
              propertyIds: null,
              expiresAt: null,
            };
          },
        },
      },
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    };
    const send = guarded(apiKeyAuth(db as never));
    compared.calls.length = 0;
    expect((await send(`Bearer ${key}`)).status).toBe(200);
    expect(lookups).toHaveLength(1);
    expect(compared.calls.map(([a, b]) => [a.toString(), b.toString()])).toEqual([
      [hashApiKey(key), hashApiKey(key)],
    ]);
  });
});

describe("Retell socket secret", () => {
  const current = "c".repeat(40);
  const previous = "p".repeat(40);
  const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

  it.each(["c".repeat(39), "short", "c".repeat(64), "", "x".repeat(40)])(
    "compares the SHA-256 digests of %j with the current and the previous secret in constant time",
    (presented) => {
      compared.calls.length = 0;
      expect(verifySocketSecrets(current, previous, presented)).toBe(false);
      expect(compared.calls.map(([a, b]) => [a.toString("hex"), b.toString("hex")])).toEqual([
        [sha256(presented), sha256(current)],
        [sha256(presented), sha256(previous)],
      ]);
    },
  );

  it("still compares against an empty previous secret, which matches nothing", () => {
    compared.calls.length = 0;
    expect(verifySocketSecrets(current, "", "")).toBe(false);
    expect(compared.calls).toHaveLength(2);
  });
});
