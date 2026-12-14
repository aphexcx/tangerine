import { z } from "@hono/zod-openapi";
import { and, eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { loadCliConfig } from "../../src/config.js";
import type { Db } from "../../src/db/client.js";
import { apiKeys, idempotencyKeys } from "../../src/db/schema.js";
import { runOperation } from "../../src/operations/run.js";
import { type Actor, defineOperation, type OperationServices } from "../../src/operations/types.js";
import { createApiKey } from "../../src/storage/api-keys.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(async () => {
  await truncateAll(db);
});

function deps(orgId: string, overrides: { db?: Db; actor?: Partial<Actor>; key?: string } = {}) {
  return {
    db: overrides.db ?? db,
    config: loadCliConfig({ NODE_ENV: "test" }),
    log: pino({ level: "silent" }),
    services: {} as OperationServices,
    actor: {
      surface: "cli-local" as const,
      orgId,
      keyId: null,
      scopes: ["read", "write", "admin"] as const,
      propertyIds: null,
      ...overrides.actor,
    },
    idempotencyKey: overrides.key,
  };
}

function counter() {
  let runs = 0;
  const op = defineOperation({
    id: "widget.create",
    propertyScope: "refused",
    summary: "Create a widget",
    risk: "write",
    flags: z.object({ data: z.record(z.string(), z.unknown()) }),
    handler: async () => ({ run: ++runs }),
  });
  return { op, runs: () => runs };
}

describe("idempotent replay", () => {
  it("hashes a request independent of its key order, so a reordered retry replays", async () => {
    const { orgId } = await seedOrg(db);
    const { op, runs } = counter();
    const first = await runOperation(op, { data: { a: 1, b: 2 } }, deps(orgId, { key: "k1" }));
    const retry = await runOperation(op, { data: { b: 2, a: 1 } }, deps(orgId, { key: "k1" }));
    expect(first).toEqual({ status: 200, body: { run: 1 }, replay: false });
    expect(retry).toEqual({ status: 200, body: { run: 1 }, replay: true });
    expect(runs()).toBe(1);
  });

  it("sweeps the organization's expired replay rows when it writes a new one", async () => {
    const a = await seedOrg(db);
    const b = await seedOrg(db, { name: "Other PM Co", phoneNumber: null });
    const expired = (orgId: string) => ({
      orgId,
      key: "old",
      operationId: "widget.create",
      requestHash: "h",
      statusCode: 200,
      response: "null",
      expiresAt: new Date(Date.now() - 1000),
    });
    await db.insert(idempotencyKeys).values([expired(a.orgId), expired(b.orgId)]);
    const { op } = counter();
    await runOperation(op, { data: {} }, deps(a.orgId, { key: "new" }));
    const keysOf = async (orgId: string) =>
      (await db.select().from(idempotencyKeys).where(eq(idempotencyKeys.orgId, orgId)))
        .map((row) => row.key)
        .sort();
    expect(await keysOf(a.orgId)).toEqual(["new"]);
    expect(await keysOf(b.orgId)).toEqual(["old"]);
  });
});

describe("API key last use", () => {
  it("refreshes last_used_at at most once a minute", async () => {
    const { orgId } = await seedOrg(db);
    const { row } = await createApiKey(db, orgId, "touch");
    const op = defineOperation({
      id: "widget.list",
      propertyScope: "refused",
      summary: "List widgets",
      risk: "read",
      handler: async () => ({ items: [] }),
    });
    const lastUsedAt = async () =>
      (
        await db
          .select({ at: apiKeys.lastUsedAt })
          .from(apiKeys)
          .where(and(eq(apiKeys.id, row.id), eq(apiKeys.orgId, orgId)))
      )[0]?.at?.getTime();
    const actor = { surface: "http" as const, keyId: row.id };

    const recent = new Date(Date.now() - 30_000);
    await db.update(apiKeys).set({ lastUsedAt: recent }).where(eq(apiKeys.id, row.id));
    await runOperation(op, {}, deps(orgId, { actor }));
    expect(await lastUsedAt()).toBe(recent.getTime());

    const stale = new Date(Date.now() - 61_000);
    await db.update(apiKeys).set({ lastUsedAt: stale }).where(eq(apiKeys.id, row.id));
    const before = Date.now();
    await runOperation(op, {}, deps(orgId, { actor }));
    expect(await lastUsedAt()).toBeGreaterThanOrEqual(before);
  });
});

describe("body refinements", () => {
  it("validates a strict PATCH body without the path id", async () => {
    const { orgId } = await seedOrg(db);
    const Body = z.strictObject({ name: z.string().optional() });
    const op = defineOperation({
      id: "widget.update",
      propertyScope: "refused",
      summary: "Update a widget",
      risk: "write",
      http: {
        method: "patch",
        path: "/widgets/{id}",
        tags: ["widgets"],
        params: z.object({ id: z.string() }),
        body: Body,
      },
      validate: Body.refine((body) => Object.keys(body).length > 0, {
        message: "at least one field is required",
      }),
      handler: async (_ctx, input) => ({ id: input.id, name: input.name }),
    });
    const updated = await runOperation(op, { id: "w1", name: "Blue" }, deps(orgId));
    expect(updated.body).toEqual({ id: "w1", name: "Blue" });
    await expect(runOperation(op, { id: "w1" }, deps(orgId))).rejects.toMatchObject({
      status: 422,
      details: [expect.objectContaining({ message: "at least one field is required" })],
    });
  });
});

describe("non-transactional operations", () => {
  it("run on the plain handle and never open a write transaction", async () => {
    const { orgId } = await seedOrg(db);
    const noTransaction = new Proxy(db, {
      get(target, property) {
        if (property === "transaction") {
          return () => {
            throw new Error("a non-transactional operation opened a transaction");
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    let plain: boolean | undefined;
    const op = defineOperation({
      id: "widget.sync",
      propertyScope: "refused",
      summary: "Sync widgets from a vendor",
      risk: "write",
      transactional: false,
      handler: async (ctx) => {
        plain = ctx.db === ctx.root;
        return { synced: true };
      },
    });
    const result = await runOperation(op, {}, deps(orgId, { db: noTransaction }));
    expect(result.body).toEqual({ synced: true });
    expect(plain).toBe(true);
  });
});
