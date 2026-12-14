import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { CallStore } from "../../src/calls/store.js";
import { loadConfig } from "../../src/config.js";
import {
  auditLog,
  events,
  webhookDeliveries,
  webhookEndpoints,
  workOrderNotes,
  workOrders,
} from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { createMetrics } from "../../src/metrics.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
const deps: Deps = {
  config: loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: "http://localhost:3000",
    TANGERINE_DB_PATH: TEST_DATABASE_PATH,
    ANTHROPIC_API_KEY: "test",
    TWILIO_ACCOUNT_SID: "ACtest",
    TWILIO_AUTH_TOKEN: "test-token",
  }),
  log: pino({ level: "silent" }),
  db,
  metrics: createMetrics(),
  telemetry: null,
  twilio: null,
  callStore: new CallStore(db),
  voiceAgentFactory: {
    create: () => {
      throw new Error("unused");
    },
  },
  triage: {
    run: async () => {
      throw new Error("unused");
    },
  },
  pmsRegistry: new Map(),
};
const app = createApp(deps);
let a: Awaited<ReturnType<typeof seedOrg>>;
let b: Awaited<ReturnType<typeof seedOrg>>;
let orderId: string;

beforeEach(async () => {
  await truncateAll(db);
  a = await seedOrg(db);
  b = await seedOrg(db, { phoneNumber: "+15550002000" });
  const [order] = await db
    .insert(workOrders)
    .values({ orgId: a.orgId, propertyId: a.propertyId, title: "Leak", description: "Leaking" })
    .returning();
  if (!order) throw new Error("missing order");
  orderId = order.id;
});

function request(
  key: string,
  method: string,
  path: string,
  body?: unknown,
  idempotencyKey?: string,
) {
  return app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("work order notes", () => {
  it("creates and pages operator and caller notes without changing the order", async () => {
    const path = `/v1/work-orders/${orderId}/notes`;
    await db.insert(webhookEndpoints).values({
      orgId: a.orgId,
      url: "https://example.com/hook",
      secret: "test",
      events: ["work_order.note_added"],
    });
    const created = await request(a.apiKey, "POST", path, { body: "  Sent plumber  " }, "note-1");
    expect(created.status).toBe(201);
    const note = await created.json();
    expect(note).toEqual({
      id: expect.any(String),
      workOrderId: orderId,
      callId: null,
      body: "Sent plumber",
      createdAt: expect.any(String),
    });
    const replay = await request(a.apiKey, "POST", path, { body: "  Sent plumber  " }, "note-1");
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(note);
    const eventRows = await db.select().from(events);
    const deliveries = await db.select().from(webhookDeliveries);
    expect(eventRows).toHaveLength(1);
    expect(eventRows[0]).toMatchObject({
      orgId: a.orgId,
      type: "work_order.note_added",
      operationId: "work-order-note.create",
      data: { note, workOrder: { id: orderId } },
    });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ eventId: eventRows[0]?.id, payload: eventRows[0]?.data });
    await db.insert(workOrderNotes).values({
      orgId: a.orgId,
      workOrderId: orderId,
      body: "Caller note",
      createdAt: new Date("2020-01-01T00:00:00.000Z"),
    });
    const first = await request(a.apiKey, "GET", `${path}?limit=1`);
    const firstPage = (await first.json()) as { items: unknown[]; nextCursor: string | null };
    expect(firstPage.items).toEqual([note]);
    expect(firstPage.nextCursor).toEqual(expect.any(String));
    const second = await request(a.apiKey, "GET", `${path}?limit=1&cursor=${firstPage.nextCursor}`);
    expect(await second.json()).toMatchObject({
      items: [{ body: "Caller note" }],
      nextCursor: null,
    });
    const [order] = await db.select().from(workOrders).where(eq(workOrders.id, orderId));
    expect(order?.description).toBe("Leaking");
  });

  it("audits a note without its body", async () => {
    const body = "Gate code 4512, tenant away until Friday";
    const created = await request(a.apiKey, "POST", `/v1/work-orders/${orderId}/notes`, { body });
    expect(created.status).toBe(201);
    const rows = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.operationId, "work-order-note.create"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.targetIds).toContain(orderId);
    expect(JSON.stringify(rows)).not.toContain(body);
  });

  it("rejects cross-tenant and missing orders, malformed cursors, and invalid bodies", async () => {
    const path = `/v1/work-orders/${orderId}/notes`;
    expect((await request(b.apiKey, "GET", path)).status).toBe(404);
    expect((await request(b.apiKey, "POST", path, { body: "intrusion" })).status).toBe(404);
    expect((await request(a.apiKey, "GET", `/v1/work-orders/${randomUUID()}/notes`)).status).toBe(
      404,
    );
    expect((await request(a.apiKey, "GET", `${path}?cursor=bad`)).status).toBe(400);
    for (const body of [
      { body: " " },
      { body: "x".repeat(10001) },
      { body: "ok", callId: randomUUID() },
    ]) {
      expect((await request(a.apiKey, "POST", path, body)).status).toBe(422);
    }
    expect(await db.select().from(workOrderNotes)).toHaveLength(0);
  });
});
