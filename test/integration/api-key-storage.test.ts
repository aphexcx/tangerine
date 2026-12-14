import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiKeys } from "../../src/db/schema.js";
import { apiKeyAuth } from "../../src/http/auth.js";
import { createApiKey, listApiKeys, revokeApiKey } from "../../src/storage/api-keys.js";
import { apiKeyToJson } from "../../src/storage/serialize.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));
afterEach(() => vi.useRealTimers());

describe("api key storage", () => {
  it("stores only the SHA-256 hex of a minted key and hands the key back once", async () => {
    const { orgId } = await seedOrg(db);
    const { row, key } = await createApiKey(db, orgId, "ci");
    const stored = JSON.stringify(await db.select().from(apiKeys).where(eq(apiKeys.id, row.id)));
    expect(stored).not.toContain(key);
    expect(row.keyHash).toBe(createHash("sha256").update(key).digest("hex"));
    expect(JSON.stringify(apiKeyToJson(row))).not.toContain(key);
    expect(JSON.stringify(await listApiKeys(db, orgId))).not.toContain(key);
  });

  it("authenticates a key by its hash alone and keeps the prefix for display", async () => {
    const { orgId } = await seedOrg(db);
    const { row, key } = await createApiKey(db, orgId, "display prefix");
    expect(row.prefix).toBe(key.slice(0, 12));
    expect(apiKeyToJson(row).prefix).toBe(row.prefix);
    const app = new Hono().use(apiKeyAuth(db)).get("/", (c) => c.text(String(c.get("apiKeyId"))));
    const whoami = () => app.request("/", { headers: { authorization: `Bearer ${key}` } });
    await db.update(apiKeys).set({ prefix: "tg_live_xxxx" }).where(eq(apiKeys.id, row.id));
    const response = await whoami();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(row.id);
    await db
      .update(apiKeys)
      .set({ keyHash: "0".repeat(64) })
      .where(eq(apiKeys.id, row.id));
    expect((await whoami()).status).toBe(401);
  });

  it("gives a key minted without scopes read and write, never admin", async () => {
    const { orgId } = await seedOrg(db);
    const { row } = await createApiKey(db, orgId, "default scopes");
    expect(row.scopes).toEqual(["read", "write"]);
  });

  it("answers a repeated revoke with the first revocation and refuses an id outside the organization", async () => {
    const own = await seedOrg(db);
    const other = await seedOrg(db, { name: "Other PM Co", phoneNumber: null });
    const { row } = await createApiKey(db, own.orgId, "short lived");
    const revokedAt = new Date("2026-03-04T05:06:07.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(revokedAt);
    const first = await revokeApiKey(db, own.orgId, row.id);
    vi.setSystemTime(new Date("2026-03-05T05:06:07.000Z"));
    const second = await revokeApiKey(db, own.orgId, row.id);
    expect(first.revokedAt?.toISOString()).toBe(revokedAt.toISOString());
    expect(second.revokedAt?.toISOString()).toBe(revokedAt.toISOString());
    await expect(revokeApiKey(db, own.orgId, randomUUID())).rejects.toMatchObject({ status: 409 });
    await expect(revokeApiKey(db, other.orgId, row.id)).rejects.toMatchObject({ status: 409 });
  });
});
