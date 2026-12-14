import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { idempotencyKeys, properties, residents } from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { createMetrics } from "../../src/metrics.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const log = pino({ level: "silent" });
const app = createApp({
  db,
  config: loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: "http://localhost:3000",
    ANTHROPIC_API_KEY: "test",
    TWILIO_ACCOUNT_SID: "ACtest",
    TWILIO_AUTH_TOKEN: "test-token",
  }),
  log,
  metrics: createMetrics(),
  pmsRegistry: new Map(),
} as unknown as Deps);

let org: Awaited<ReturnType<typeof seedOrg>>;
const start = new Date("2026-01-01T00:00:00.000Z");
const day = 24 * 60 * 60 * 1000;
const body = { name: "Initial property", address: "1 Main St" };

async function create(input = body) {
  const response = await app.request("/v1/properties", {
    method: "POST",
    headers: {
      authorization: `Bearer ${org.apiKey}`,
      "content-type": "application/json",
      "idempotency-key": "initial-property-operation",
    },
    body: JSON.stringify(input),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

beforeEach(async () => {
  await truncateAll(db);
  org = await seedOrg(db);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
afterAll(() => sqlite.close());

describe("initial property operation idempotency window", () => {
  it("replays the original response before expiry and rejects a changed request", async () => {
    const first = await create();
    expect(first.status).toBe(201);
    const [record] = await db.select().from(idempotencyKeys);
    expect(record?.expiresAt.getTime()).toBe(start.getTime() + day);

    vi.setSystemTime(start.getTime() + day - 1);
    expect(await create()).toEqual(first);
    const changed = await create({ ...body, name: "Changed" });
    expect(changed.status).toBe(422);
    expect(changed.body).toMatchObject({ error: { code: "idempotency_key_reused" } });
    expect(await db.select().from(properties).where(eq(properties.orgId, org.orgId))).toHaveLength(
      2,
    );
    expect((await db.select().from(idempotencyKeys))[0]?.expiresAt).toEqual(record?.expiresAt);
  });

  it("fails at the exact expiry instant and rolls back the new property", async () => {
    expect((await create()).status).toBe(201);
    const created = vi.spyOn(log, "info");
    vi.setSystemTime(start.getTime() + day);
    const retry = await create();
    expect(retry.status).toBe(500);
    expect(retry.body).toMatchObject({ error: { code: "internal_error" } });
    expect(created).toHaveBeenCalledWith(
      { orgId: org.orgId, propertyId: expect.any(String) },
      "property created",
    );
    expect(await db.select().from(properties).where(eq(properties.orgId, org.orgId))).toHaveLength(
      2,
    );
    expect(await db.select().from(idempotencyKeys)).toHaveLength(1);
  });

  it("creates a new property after expiry instead of replaying", async () => {
    const first = await create();
    vi.setSystemTime(start.getTime() + day + 1);
    const retry = await create();
    expect(retry.status).toBe(201);
    expect(retry.body).toMatchObject(body);
    expect(retry.body.id).not.toBe(first.body.id);
    expect(await db.select().from(properties).where(eq(properties.orgId, org.orgId))).toHaveLength(
      3,
    );
    const [record] = await db.select().from(idempotencyKeys);
    expect(record?.expiresAt.getTime()).toBe(start.getTime() + 2 * day + 1);
  });
});

describe("an idempotency key reused across operations", () => {
  it("refuses to replay one operation's response for another with the same input", async () => {
    await db.insert(residents).values({
      id: org.propertyId,
      orgId: org.orgId,
      name: "Sam",
      phone: "+15551234567",
    });
    const patch = (path: string) =>
      app.request(path, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${org.apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "shared-across-operations",
        },
        body: JSON.stringify({ name: "Renamed" }),
      });
    expect((await patch(`/v1/properties/${org.propertyId}`)).status).toBe(200);
    const reused = await patch(`/v1/residents/${org.propertyId}`);
    expect(reused.status).toBe(422);
    expect(await reused.json()).toMatchObject({ error: { code: "idempotency_key_reused" } });
    const [resident] = await db.select().from(residents).where(eq(residents.id, org.propertyId));
    expect(resident?.name).toBe("Sam");
  });
});
