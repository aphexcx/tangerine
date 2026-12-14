import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import pino from "pino";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallStore } from "../../src/calls/store.js";
import { loadConfig } from "../../src/config.js";
import type { Db } from "../../src/db/client.js";
import { events, webhookDeliveries, webhookEndpoints } from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { emitEvent } from "../../src/events/emit.js";
import { followEvents, readCursorFile, writeCursorFile } from "../../src/events/follow.js";
import { latestEventSeq } from "../../src/events/store.js";
import { createApp, type Env } from "../../src/http/app.js";
import { eventStreamRoutes } from "../../src/http/routes/events.js";
import { WorkOrderUpdatedData } from "../../src/http/schemas.js";
import { createMcpApp } from "../../src/mcp/http.js";
import { INVALID_PARAMS } from "../../src/mcp/protocol.js";
import { createMcpHandler } from "../../src/mcp/server.js";
import { createMetrics } from "../../src/metrics.js";
import type { Actor, OperationServices } from "../../src/operations/types.js";
import { createApiKey } from "../../src/storage/api-keys.js";
import { enqueueWebhookEvent } from "../../src/webhooks/enqueue.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

const config = loadConfig({
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "http://localhost:3000",
  TANGERINE_DB_PATH: TEST_DATABASE_PATH,
  ANTHROPIC_API_KEY: "test",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test",
});

const services: OperationServices = {
  triage: { run: vi.fn() } as unknown as OperationServices["triage"],
  metrics: createMetrics(),
  pmsRegistry: new Map() as OperationServices["pmsRegistry"],
};

function buildDeps(handle: Db = db): Deps {
  return {
    config,
    log: pino({ level: "silent" }),
    db: handle,
    metrics: services.metrics,
    telemetry: null,
    anthropic: {} as Deps["anthropic"],
    twilio: null,
    callStore: {} as CallStore,
    voiceAgentFactory: {
      create: () => {
        throw new Error("the events tests never build a voice agent");
      },
    },
    triage: services.triage,
    pmsRegistry: services.pmsRegistry,
  };
}

const api = () => createApp(buildDeps());

async function orgEvents(orgId: string) {
  return db.select().from(events).where(eq(events.orgId, orgId)).orderBy(asc(events.seq));
}

async function subscribe(orgId: string): Promise<void> {
  await db.insert(webhookEndpoints).values({
    orgId,
    url: "https://pm.example.com/hooks",
    secret: "whsec_test",
    events: ["work_order.created", "work_order.updated", "call.completed"],
  });
}

beforeEach(async () => {
  await truncateAll(db);
  vi.stubEnv("TANGERINE_DB_PATH", TEST_DATABASE_PATH);
  vi.stubEnv("NODE_ENV", "test");
});
afterEach(() => vi.unstubAllEnvs());

describe("the event log", () => {
  it("writes one event per webhook event, in the producing transaction, and points the delivery at it", async () => {
    const seeded = await seedOrg(db);
    await subscribe(seeded.orgId);
    const app = api();

    const created = await app.request("/v1/work-orders", {
      method: "POST",
      headers: { authorization: `Bearer ${seeded.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ propertyId: seeded.propertyId, title: "Dripping faucet" }),
    });
    expect(created.status).toBe(201);
    const workOrder = (await created.json()) as { id: string };

    const patched = await app.request(`/v1/work-orders/${workOrder.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${seeded.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ status: "assigned" }),
    });
    expect(patched.status).toBe(200);

    const rows = await orgEvents(seeded.orgId);
    expect(rows.map((row) => row.seq)).toEqual([1, 2]);
    expect(rows.map((row) => row.type)).toEqual(["work_order.created", "work_order.updated"]);
    expect(rows[0]?.operationId).toBeNull();
    expect(rows[1]?.operationId).toBe("work-order.update");
    const updated = rows[1];
    if (!updated) throw new Error("the update event is missing");
    expect((updated.data as { changed: string[] }).changed).toEqual(["status"]);

    const deliveries = await db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.orgId, seeded.orgId));
    expect(deliveries).toHaveLength(2);
    for (const delivery of deliveries) {
      const event = rows.find((row) => row.type === delivery.eventType);
      expect(delivery.eventId, delivery.eventType).toBe(event?.id);
      expect(delivery.payload).toEqual(event?.data);
    }
  });

  it("keeps the seq gapless under concurrent writers and rolls the event back with its change", async () => {
    const seeded = await seedOrg(db);
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        emitEvent(db, seeded.orgId, "call.completed", { index }),
      ),
    );
    const rows = await orgEvents(seeded.orgId);
    expect(rows.map((row) => row.seq)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));

    const before = rows.length;
    await expect(
      db.transaction(async (tx) => {
        await emitEvent(tx, seeded.orgId, "call.completed", { doomed: true });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await orgEvents(seeded.orgId)).toHaveLength(before);
    expect(await latestEventSeq(db, seeded.orgId)).toBe(before);
  });

  it("starts every organization at seq 1", async () => {
    const a = await seedOrg(db);
    const b = await seedOrg(db, { phoneNumber: null, name: "Other" });
    await emitEvent(db, a.orgId, "call.completed", {});
    await emitEvent(db, a.orgId, "call.completed", {});
    await emitEvent(db, b.orgId, "call.completed", {});
    expect((await orgEvents(a.orgId)).map((row) => row.seq)).toEqual([1, 2]);
    expect((await orgEvents(b.orgId)).map((row) => row.seq)).toEqual([1]);
  });

  it("refuses a second event with a seq the organization already holds", async () => {
    const seeded = await seedOrg(db);
    await emitEvent(db, seeded.orgId, "call.completed", {});
    await expect(
      db.insert(events).values({ orgId: seeded.orgId, seq: 1, type: "call.completed", data: {} }),
    ).rejects.toMatchObject({
      cause: {
        message: expect.stringMatching(/UNIQUE constraint failed: events\.org_id, events\.seq/),
      },
    });
    expect((await orgEvents(seeded.orgId)).map((row) => row.seq)).toEqual([1]);
  });

  it("logs the event with no endpoint subscribed, and rolls the event and its deliveries back with the change", async () => {
    const seeded = await seedOrg(db);
    expect(
      await enqueueWebhookEvent(db, seeded.orgId, "call.completed", { callId: "unsubscribed" }),
    ).toBe(0);
    expect((await orgEvents(seeded.orgId)).map((row) => row.data)).toEqual([
      { callId: "unsubscribed" },
    ]);

    await subscribe(seeded.orgId);
    await expect(
      db.transaction(async (tx) => {
        expect(
          await enqueueWebhookEvent(tx, seeded.orgId, "call.completed", { callId: "doomed" }),
        ).toBe(1);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect((await orgEvents(seeded.orgId)).map((row) => row.data)).toEqual([
      { callId: "unsubscribed" },
    ]);
    expect(
      await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.orgId, seeded.orgId)),
    ).toEqual([]);
  });

  it("fires work_order.updated on a real status change only", async () => {
    const seeded = await seedOrg(db);
    await subscribe(seeded.orgId);
    const app = api();
    const headers = {
      authorization: `Bearer ${seeded.apiKey}`,
      "content-type": "application/json",
    };
    const created = await app.request("/v1/work-orders", {
      method: "POST",
      headers,
      body: JSON.stringify({ propertyId: seeded.propertyId, title: "Dripping faucet" }),
    });
    const { id } = (await created.json()) as { id: string };
    const patch = (body: Record<string, unknown>) =>
      app.request(`/v1/work-orders/${id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify(body),
      });

    expect((await patch({ status: "assigned" })).status).toBe(200);
    expect((await patch({ status: "assigned" })).status).toBe(200);
    expect((await patch({ title: "Dripping kitchen faucet" })).status).toBe(200);
    expect((await patch({ externalRef: "WO-1" })).status).toBe(200);
    expect((await patch({ status: "in_progress" })).status).toBe(200);

    const updates = (await orgEvents(seeded.orgId)).filter(
      (row) => row.type === "work_order.updated",
    );
    expect(
      updates.map((row) => (row.data as { workOrder: { status: string } }).workOrder.status),
    ).toEqual(["assigned", "in_progress"]);
    expect(updates.map((row) => row.seq)).toEqual([2, 3]);
    const deliveries = await db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.orgId, seeded.orgId));
    expect(deliveries.filter((row) => row.eventType === "work_order.updated")).toHaveLength(2);
    for (const delivery of deliveries.filter((row) => row.eventType === "work_order.updated")) {
      const parsed = WorkOrderUpdatedData.safeParse(delivery.payload);
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    }
  });

  it("lists events after a cursor, oldest first, exactly once, and only for the caller's org", async () => {
    const a = await seedOrg(db);
    const b = await seedOrg(db, { phoneNumber: null, name: "Other" });
    for (const orgId of [a.orgId, b.orgId]) {
      for (let index = 0; index < 3; index++) {
        await emitEvent(db, orgId, "call.completed", { index });
      }
    }
    const app = api();
    const get = async (key: string, query: string) => {
      const response = await app.request(`/v1/events${query}`, {
        headers: { authorization: `Bearer ${key}` },
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };

    const all = await get(a.apiKey, "?after=0&limit=10");
    expect(all.status).toBe(200);
    const items = all.body.items as { id: string; seq: number }[];
    expect(items.map((item) => item.seq)).toEqual([1, 2, 3]);
    expect(new Set(items.map((item) => item.id)).size).toBe(3);
    expect(all.body.nextCursor).toBe("3");

    const idle = await get(a.apiKey, `?after=${all.body.nextCursor}&limit=10`);
    expect((idle.body.items as unknown[]).length).toBe(0);
    expect(idle.body.nextCursor).toBe("3");

    const page = await get(a.apiKey, "?after=0&limit=2");
    expect((page.body.items as { seq: number }[]).map((item) => item.seq)).toEqual([1, 2]);
    expect(page.body.nextCursor).toBe("2");

    const other = await get(b.apiKey, "?after=0&limit=10");
    expect((other.body.items as { seq: number }[]).map((item) => item.seq)).toEqual([1, 2, 3]);

    const invalid = await get(a.apiKey, "?after=abc");
    expect(invalid.status).toBe(422);
  });
});

describe("the follower", () => {
  it("resumes from its cursor file after a graceful stop with no gap and no duplicate", async () => {
    const seeded = await seedOrg(db);
    for (let index = 0; index < 5; index++) {
      await emitEvent(db, seeded.orgId, "call.completed", { index });
    }
    const dir = mkdtempSync(join(tmpdir(), "tangerine-follow-"));
    const cursorFile = join(dir, "cursor.json");
    try {
      const printed: number[] = [];
      const stopped = new AbortController();
      const first = await followEvents({
        db,
        orgId: seeded.orgId,
        after: 0,
        cursorFile,
        signal: stopped.signal,
        pollMs: 10,
        write: (event) => {
          printed.push(event.seq);
          if (printed.length === 2) stopped.abort();
        },
      });
      expect(printed).toEqual([1, 2]);
      expect(first).toMatchObject({ followed: 2, cursor: 2, interrupted: true });
      expect(readCursorFile(cursorFile)).toBe(2);

      const resumed = await followEvents({
        db,
        orgId: seeded.orgId,
        after: readCursorFile(cursorFile) ?? 0,
        limit: 3,
        cursorFile,
        signal: new AbortController().signal,
        pollMs: 10,
        write: (event) => {
          printed.push(event.seq);
        },
      });
      expect(printed).toEqual([1, 2, 3, 4, 5]);
      expect(resumed).toMatchObject({ followed: 3, cursor: 5, interrupted: false });
      expect(readCursorFile(cursorFile)).toBe(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops on --limit, and picks up events written while it is waiting", async () => {
    const seeded = await seedOrg(db);
    const printed: number[] = [];
    const running = followEvents({
      db,
      orgId: seeded.orgId,
      after: 0,
      limit: 2,
      signal: new AbortController().signal,
      pollMs: 10,
      write: (event) => {
        printed.push(event.seq);
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    await emitEvent(db, seeded.orgId, "call.completed", { index: 0 });
    await emitEvent(db, seeded.orgId, "call.completed", { index: 1 });
    const result = await running;
    expect(printed).toEqual([1, 2]);
    expect(result).toMatchObject({ followed: 2, cursor: 2, interrupted: false });
  });

  it("stops during a long idle poll as soon as the signal aborts", async () => {
    const seeded = await seedOrg(db);
    const controller = new AbortController();
    const run = followEvents({
      db,
      orgId: seeded.orgId,
      after: 0,
      signal: controller.signal,
      write: () => undefined,
      pollMs: 60_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    const outcome = await Promise.race([
      run,
      new Promise((resolve) => setTimeout(() => resolve("still sleeping"), 1_000)),
    ]);
    expect(outcome).toEqual({ followed: 0, cursor: 0, interrupted: true });
  });

  it("refuses a cursor file it cannot use instead of silently starting over", () => {
    const dir = mkdtempSync(join(tmpdir(), "tangerine-cursor-"));
    try {
      const path = join(dir, "cursor.json");
      expect(readCursorFile(path)).toBeNull();
      writeCursorFile(path, 7);
      expect(readCursorFile(path)).toBe(7);
      expect(readFileSync(path, "utf8").trim()).toBe('{"seq":7}');
      writeCursorFile(path, 8);
      expect(readCursorFile(path)).toBe(8);

      const garbage = join(dir, "garbage.json");
      writeFileSync(garbage, "not json");
      expect(() => readCursorFile(garbage)).toThrow(/not JSON/);
      const shapeless = join(dir, "shapeless.json");
      writeFileSync(shapeless, '{"cursor":"3"}');
      expect(() => readCursorFile(shapeless)).toThrow(/no usable "seq"/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

type SseEvent = { id: string | undefined; data: string };

function readSse(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("response has no body");
  const decoder = new TextDecoder();
  const found: SseEvent[] = [];
  let buffer = "";
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = block
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n");
          const id = block
            .split("\n")
            .find((line) => line.startsWith("id:"))
            ?.slice(3)
            .trim();
          if (data.length > 0) found.push({ id, data });
        }
      }
    } catch {}
  })();
  return {
    found,
    async waitFor(count: number, timeoutMs = 2_000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (found.length < count) {
        if (Date.now() > deadline) {
          throw new Error(`waited for ${count} events, got ${found.length}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    close: () => reader.cancel(),
  };
}

function streamApp(orgId: string, handle: Db = db): Hono<Env> {
  const app = new Hono<Env>();
  app.use("*", async (c, next) => {
    c.set("orgId", orgId);
    c.set("scopes", ["read"]);
    c.set("propertyIds", null);
    await next();
  });
  app.route(
    "/",
    eventStreamRoutes(buildDeps(handle), {
      pollIntervalMs: 20,
      heartbeatMs: 100,
      maxDurationMs: 10_000,
    }),
  );
  return app;
}

describe("the SSE stream", () => {
  it("sends each event once, with its seq as the id, and resumes from Last-Event-ID after a restart", async () => {
    const seeded = await seedOrg(db);
    await emitEvent(db, seeded.orgId, "call.completed", { callId: "one" });
    await emitEvent(db, seeded.orgId, "call.completed", { callId: "two" });

    const response = await streamApp(seeded.orgId).request("/events/stream?after=0");
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const first = readSse(response);
    await first.waitFor(2);
    expect(first.found.map((event) => event.id)).toEqual(["1", "2"]);
    expect(first.found.map((event) => (JSON.parse(event.data) as { seq: number }).seq)).toEqual([
      1, 2,
    ]);

    await emitEvent(db, seeded.orgId, "call.completed", { callId: "three" });
    await first.waitFor(3);
    expect(first.found[2]?.id).toBe("3");
    await first.close();

    await emitEvent(db, seeded.orgId, "call.completed", { callId: "four" });
    const restarted = testDb();
    try {
      const resumed = readSse(
        await streamApp(seeded.orgId, restarted.db).request("/events/stream", {
          headers: { "last-event-id": "3" },
        }),
      );
      await resumed.waitFor(1);
      expect(resumed.found.map((event) => event.id)).toEqual(["4"]);
      await resumed.close();
    } finally {
      restarted.sqlite.close();
    }
  });

  it("sends as SSE data the same object GET /v1/events lists for that event", async () => {
    const seeded = await seedOrg(db);
    await emitEvent(db, seeded.orgId, "work_order.updated", {
      workOrder: { id: "wo-1", status: "assigned" },
      changed: ["status"],
    });
    const headers = { authorization: `Bearer ${seeded.apiKey}` };
    const listed = await api().request("/v1/events?after=0", { headers });
    const { items } = (await listed.json()) as { items: unknown[] };
    const stream = readSse(await api().request("/v1/events/stream?after=0", { headers }));
    await stream.waitFor(1);
    await stream.close();
    expect(items).toHaveLength(1);
    expect(JSON.parse(stream.found[0]?.data ?? "null")).toEqual(items[0]);
  });

  it("ends its poll loop as soon as the client disconnects during a long idle poll", async () => {
    const seeded = await seedOrg(db);
    const lines: string[] = [];
    const log = pino({ level: "debug" }, { write: (line: string) => lines.push(line) });
    const app = new Hono<Env>();
    app.use("*", async (c, next) => {
      c.set("orgId", seeded.orgId);
      c.set("scopes", ["read"]);
      c.set("propertyIds", null);
      await next();
    });
    app.route("/", eventStreamRoutes({ ...buildDeps(), log }, { pollIntervalMs: 60_000 }));
    const client = new AbortController();
    const response = await app.request("/events/stream", { signal: client.signal });
    await response.body?.getReader().read();
    await new Promise((resolve) => setTimeout(resolve, 100));
    client.abort();
    const deadline = Date.now() + 1_000;
    while (!lines.some((line) => line.includes("event stream closed")) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(lines.some((line) => line.includes("event stream closed"))).toBe(true);
  });

  it("closes a connection once it reaches its maximum duration, and the client resumes from its cursor", async () => {
    const seeded = await seedOrg(db);
    await emitEvent(db, seeded.orgId, "call.completed", { callId: "one" });
    const app = new Hono<Env>();
    app.use("*", async (c, next) => {
      c.set("orgId", seeded.orgId);
      c.set("scopes", ["read"]);
      c.set("propertyIds", null);
      await next();
    });
    app.route(
      "/",
      eventStreamRoutes(buildDeps(), {
        pollIntervalMs: 20,
        heartbeatMs: 1_000,
        maxDurationMs: 150,
      }),
    );
    const response = await app.request("/events/stream?after=0");
    const body = await Promise.race([
      response.text(),
      new Promise<string>((resolve) => setTimeout(() => resolve("still open after 2s"), 2_000)),
    ]);
    expect(body).toContain("id: 1");
    expect(body).not.toContain("still open");

    await emitEvent(db, seeded.orgId, "call.completed", { callId: "two" });
    const resumed = readSse(
      await streamApp(seeded.orgId).request("/events/stream", {
        headers: { "last-event-id": "1" },
      }),
    );
    await resumed.waitFor(1);
    expect(resumed.found.map((event) => event.id)).toEqual(["2"]);
    await resumed.close();
  });

  it("starts at the head with no cursor and refuses a malformed after cursor", async () => {
    const seeded = await seedOrg(db);
    await emitEvent(db, seeded.orgId, "call.completed", { callId: "old" });
    const tail = readSse(await streamApp(seeded.orgId).request("/events/stream"));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(tail.found).toHaveLength(0);
    await emitEvent(db, seeded.orgId, "call.completed", { callId: "new" });
    await tail.waitFor(1);
    expect(JSON.parse(tail.found[0]?.data ?? "{}")).toMatchObject({ seq: 2 });
    await tail.close();

    const bad = await streamApp(seeded.orgId).request("/events/stream?after=nope");
    expect(bad.status).toBe(400);
  });

  it("authenticates on the public API like every other /v1 route", async () => {
    const seeded = await seedOrg(db);
    expect((await api().request("/v1/events/stream?after=0")).status).toBe(401);

    await emitEvent(db, seeded.orgId, "call.completed", {});
    const authed = await api().request("/v1/events/stream?after=0", {
      headers: { authorization: `Bearer ${seeded.apiKey}` },
    });
    expect(authed.status).toBe(200);
    const stream = readSse(authed);
    await stream.waitFor(1);
    expect(stream.found[0]?.id).toBe("1");
    await stream.close();
  });

  it("rejects property-scoped and non-read keys before opening a stream", async () => {
    const seeded = await seedOrg(db);
    await emitEvent(db, seeded.orgId, "call.completed", { sensitive: "other property" });
    for (const options of [
      { scopes: ["read"] as const, propertyIds: [seeded.propertyId] },
      { scopes: ["read"] as const, propertyIds: [] },
      { scopes: ["write"] as const, propertyIds: null },
    ]) {
      const { key } = await createApiKey(db, seeded.orgId, "restricted", {
        scopes: [...options.scopes],
        propertyIds: options.propertyIds,
      });
      const response = await api().request("/v1/events/stream?after=0", {
        headers: { authorization: `Bearer ${key}` },
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "scope_denied" } });
      expect(response.headers.get("content-type")).not.toContain("text/event-stream");
    }
  });

  it("does not expose office message events to property-scoped keys", async () => {
    const seeded = await seedOrg(db);
    await emitEvent(db, seeded.orgId, "office_message.created", {
      propertyId: seeded.propertyId,
      messageId: "private",
    });
    const { key } = await createApiKey(db, seeded.orgId, "restricted", {
      scopes: ["read"],
      propertyIds: [seeded.propertyId],
    });
    const headers = { authorization: `Bearer ${key}` };
    for (const path of ["/v1/events?after=0", "/v1/events/stream?after=0"]) {
      const response = await api().request(path, { headers });
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("private");
    }
  });
});

describe("the events surfaces", () => {
  async function run(argv: string[]) {
    const { main } = await import("../../src/cli.js");
    const out: string[] = [];
    const err: string[] = [];
    const capture = (sink: string[]) =>
      ((chunk: string | Uint8Array) => {
        sink.push(String(chunk));
        return true;
      }) as typeof process.stdout.write;
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capture(out));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(capture(err));
    try {
      const code = await main(argv);
      return { code, stdout: out.join(""), stderr: err.join("") };
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  }

  it("starts after the furthest of the cursor file and --after, and at the head with neither", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tangerine-follow-start-"));
    try {
      const firstSeq = async (name: string, cursor: number | null, after: string[]) => {
        const seeded = await seedOrg(db, { phoneNumber: null, name });
        for (let index = 0; index < 4; index++) {
          await emitEvent(db, seeded.orgId, "call.completed", { index });
        }
        const cursorFile = join(dir, `${name}.json`);
        if (cursor !== null) writeCursorFile(cursorFile, cursor);
        const following = run([
          "events",
          "follow",
          "--org",
          seeded.orgId,
          "--limit",
          "1",
          ...after,
          ...(cursor === null ? [] : ["--cursor-file", cursorFile]),
        ]);
        let settled = false;
        void following.finally(() => {
          settled = true;
        });
        for (let index = 4; !settled; index++) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          if (!settled) await emitEvent(db, seeded.orgId, "call.completed", { index });
        }
        const { stdout } = await following;
        return (JSON.parse(stdout.trim().split("\n")[0] ?? "{}") as { seq: number }).seq;
      };
      expect(await firstSeq("cursor-only", 2, [])).toBe(3);
      expect(await firstSeq("cursor-ahead", 2, ["--after", "1"])).toBe(3);
      expect(await firstSeq("after-ahead", 1, ["--after", "2"])).toBe(3);
      expect(await firstSeq("after-only", null, ["--after", "1"])).toBe(2);
      expect(await firstSeq("neither", null, [])).toBeGreaterThan(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names the cursor file and what is wrong with it, and exits 1, when the file is unusable", async () => {
    const seeded = await seedOrg(db);
    const dir = mkdtempSync(join(tmpdir(), "tangerine-follow-bad-cursor-"));
    try {
      const refused = async (contents: string) => {
        const cursorFile = join(dir, "cursor.json");
        writeFileSync(cursorFile, contents);
        const result = await run([
          "events",
          "follow",
          "--org",
          seeded.orgId,
          "--limit",
          "1",
          "--cursor-file",
          cursorFile,
        ]);
        return [result.code, result.stdout, result.stderr.replace(cursorFile, "<file>")];
      };
      expect(await refused('{"seq":-1}\n')).toEqual([
        1,
        "",
        'error: --cursor-file <file> has no usable "seq"\n',
      ]);
      expect(await refused("{}")).toEqual([
        1,
        "",
        'error: --cursor-file <file> has no usable "seq"\n',
      ]);
      expect(await refused("seq")).toEqual([1, "", "error: --cursor-file <file> is not JSON\n"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prints one JSON object per line from the CLI and the same page over MCP and HTTP", async () => {
    const seeded = await seedOrg(db);
    for (let index = 0; index < 3; index++) {
      await emitEvent(db, seeded.orgId, "call.completed", { index });
    }
    const dir = mkdtempSync(join(tmpdir(), "tangerine-cli-events-"));
    const cursorFile = join(dir, "cursor.json");
    try {
      const followed = await run([
        "events",
        "follow",
        "--org",
        seeded.orgId,
        "--after",
        "0",
        "--limit",
        "3",
        "--cursor-file",
        cursorFile,
      ]);
      expect(followed.code).toBe(0);
      const lines = followed.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { seq: number });
      expect(lines.map((line) => line.seq)).toEqual([1, 2, 3]);
      expect(readCursorFile(cursorFile)).toBe(3);

      const listed = await run([
        "events",
        "list",
        "--org",
        seeded.orgId,
        "--after",
        "2",
        "--limit",
        "5",
      ]);
      expect(listed.code).toBe(0);
      const page = JSON.parse(listed.stdout) as { items: { seq: number }[]; nextCursor: string };
      expect(page.items.map((item) => item.seq)).toEqual([3]);
      expect(page.nextCursor).toBe("3");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const handler = createMcpHandler({ db, config, log: pino({ level: "silent" }), services });
    const actor: Actor = {
      surface: "mcp",
      orgId: seeded.orgId,
      keyId: null,
      scopes: ["read", "write", "admin"],
      propertyIds: null,
    };
    const mcp = (await handler.handle(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "event_list", arguments: { after: 1, limit: 1 } },
      },
      actor,
    )) as { result?: { content?: { text?: string }[] } };
    const mcpPage = JSON.parse(mcp.result?.content?.[0]?.text ?? "null") as unknown;

    const http = await api().request("/v1/events?after=1&limit=1", {
      headers: { authorization: `Bearer ${seeded.apiKey}` },
    });
    expect(http.status).toBe(200);
    expect(mcpPage).toEqual(await http.json());

    const listedTools = (await handler.handle(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      actor,
    )) as { result?: { tools?: { name?: string }[] } };
    const names = (listedTools.result?.tools ?? []).map((tool) => tool.name);
    expect(names).toContain("event_list");
    expect(names).not.toContain("event_follow");

    const remote = createMcpApp({
      db,
      config,
      log: pino({ level: "silent" }),
      services,
      path: "/mcp",
    });
    const refused = await remote.request("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${seeded.apiKey}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        host: "localhost:3000",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "event_follow", arguments: {} },
      }),
    });
    const body = (await refused.json()) as { error?: { code?: number } };
    expect(body.error?.code).toBe(INVALID_PARAMS);
  });
});

describe("events follow, as a process", () => {
  function child(argv: string[]): ChildProcess {
    return spawn(process.execPath, ["--import", "tsx", "src/cli.ts", ...argv], {
      cwd: ROOT,
      env: {
        ...process.env,
        NODE_ENV: "test",
        TANGERINE_MODE: "local",
        TANGERINE_DB_PATH: TEST_DATABASE_PATH,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  function lines(child: ChildProcess) {
    const seen: string[] = [];
    const stderr: string[] = [];
    let buffer = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        seen.push(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
      }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => stderr.push(chunk));
    return {
      seen,
      stderr,
      async waitFor(count: number, timeoutMs = 15_000) {
        const deadline = Date.now() + timeoutMs;
        while (seen.length < count) {
          if (Date.now() > deadline) {
            throw new Error(
              `follower printed ${seen.length} line(s); stderr: ${stderr.join("") || "(none)"}`,
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      },
    };
  }

  it("stops on SIGINT where it was, and the next process resumes without a gap or a repeat", async () => {
    const seeded = await seedOrg(db);
    for (let index = 0; index < 2; index++) {
      await emitEvent(db, seeded.orgId, "call.completed", { index });
    }
    const dir = mkdtempSync(join(tmpdir(), "tangerine-sigint-"));
    const cursorFile = join(dir, "cursor.json");
    try {
      const first = child([
        "events",
        "follow",
        "--org",
        seeded.orgId,
        "--after",
        "0",
        "--cursor-file",
        cursorFile,
      ]);
      const out = lines(first);
      await out.waitFor(2);
      first.kill("SIGINT");
      const [code] = await once(first, "exit");
      expect(code).toBe(130);
      expect(out.seen.map((line) => (JSON.parse(line) as { seq: number }).seq)).toEqual([1, 2]);
      expect(readCursorFile(cursorFile)).toBe(2);

      await emitEvent(db, seeded.orgId, "call.completed", { index: 2 });
      const second = child([
        "events",
        "follow",
        "--org",
        seeded.orgId,
        "--cursor-file",
        cursorFile,
      ]);
      const resumed = lines(second);
      await resumed.waitFor(1);
      expect((JSON.parse(resumed.seen[0] ?? "{}") as { seq: number }).seq).toBe(3);
      expect(resumed.seen.map((line) => (JSON.parse(line) as { seq: number }).seq)).toEqual([3]);
      second.kill("SIGTERM");
      const [clean] = await once(second, "exit");
      expect(clean).toBe(0);
      expect(readCursorFile(cursorFile)).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
