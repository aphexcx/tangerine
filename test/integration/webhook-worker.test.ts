import { createHmac } from "node:crypto";
import { logs } from "@opentelemetry/api";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { webhookDeliveries, webhookEndpoints } from "../../src/db/schema.js";
import { createMetrics } from "../../src/metrics.js";
import { DELIVERY_OUTCOMES } from "../../src/telemetry/catalog.js";
import { configureUsage, resetUsage } from "../../src/telemetry/usage.js";
import { DELIVERY_TIMEOUT_MS, MAX_ATTEMPTS } from "../../src/webhooks/dispatch.js";
import { enqueueWebhookEvent } from "../../src/webhooks/enqueue.js";
import { verifySignature } from "../../src/webhooks/sign.js";
import { LEASE_MS, processOneDelivery, startWebhookWorker } from "../../src/webhooks/worker.js";
import { installOtelMetrics, type OtelMetrics } from "../fakes/otel-metrics.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
let otel: OtelMetrics;
beforeEach(async () => {
  await truncateAll(db);
  otel = installOtelMetrics();
});

const log = pino({ enabled: false });
const SECRET = "whsec_integration";

type Captured = { url: string; body: string; headers: Record<string, string> };

function fakeFetch(respond: (c: Captured) => Promise<Response>) {
  const captured: Captured[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const c = {
      url: String(input),
      body: String(init?.body),
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    captured.push(c);
    return respond(c);
  }) as unknown as typeof fetch;
  return { fetchImpl, captured };
}

async function seedEndpoint(orgId: string, active = true) {
  const [endpoint] = await db
    .insert(webhookEndpoints)
    .values({
      orgId,
      url: "https://pm.example.com/tangerine",
      secret: SECRET,
      events: ["call.completed", "call.triaged", "work_order.created"],
      active,
    })
    .returning();
  if (!endpoint) throw new Error("no endpoint");
  return endpoint;
}

async function enqueue(orgId: string, data: Record<string, unknown> = { callId: "c1" }) {
  const n = await enqueueWebhookEvent(db, orgId, "call.completed", data);
  const [row] = await db.select().from(webhookDeliveries);
  if (!row) throw new Error("no delivery row");
  return { count: n, row };
}

const reload = async (id: string) => {
  const [row] = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, id));
  if (!row) throw new Error("delivery vanished");
  return row;
};

function deps() {
  return { db, log, metrics: createMetrics(otel.meter) };
}

async function outcomeCounts(): Promise<Record<string, number>> {
  const points = await otel.points("tangerine.webhook.deliveries");
  return Object.fromEntries(points.map((point) => [String(point.attributes.outcome), point.value]));
}

describe("webhook worker", () => {
  it("records no usage fact or outcome for a delivery whose row update failed", async () => {
    const exporter = new InMemoryLogRecordExporter();
    const provider = new LoggerProvider({
      processors: [new SimpleLogRecordProcessor({ exporter })],
    });
    expect(logs.setGlobalLoggerProvider(provider)).toBe(true);
    configureUsage({ salt: null, enabled: true, logger: null });
    try {
      const { orgId } = await seedOrg(db);
      await seedEndpoint(orgId);
      await enqueue(orgId);
      const failing = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop !== "update") return Reflect.get(target, prop, receiver);
          return (table: Parameters<typeof db.update>[0]) => {
            const builder = target.update(table);
            return {
              set: (values: { status?: string }) =>
                values.status === "delivered"
                  ? { where: () => Promise.reject(new Error("disk I/O error")) }
                  : builder.set(values as never),
            };
          };
        },
      });
      const { fetchImpl } = fakeFetch(async () => new Response("ok", { status: 200 }));
      await expect(processOneDelivery({ ...deps(), db: failing }, fetchImpl)).rejects.toThrow(
        "disk I/O error",
      );
      await provider.forceFlush();
      expect(
        exporter
          .getFinishedLogRecords()
          .filter((record) => record.eventName === "tangerine.webhook.delivery"),
      ).toEqual([]);
      expect(await outcomeCounts()).toEqual({});
    } finally {
      resetUsage();
      logs.disable();
      await provider.shutdown();
    }
  });

  it("leases a claimed row for longer than one delivery attempt may take", () => {
    expect(LEASE_MS).toBeGreaterThan(DELIVERY_TIMEOUT_MS);
  });

  it("returns false and calls nothing when no delivery is due", async () => {
    const { fetchImpl } = fakeFetch(async () => new Response(null, { status: 200 }));
    expect(await processOneDelivery(deps(), fetchImpl)).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("retries with backoff after a 503 and records the error", async () => {
    const { orgId } = await seedOrg(db);
    await seedEndpoint(orgId);
    const { row } = await enqueue(orgId);
    const { fetchImpl } = fakeFetch(async () => new Response("down", { status: 503 }));
    const d = deps();

    const before = Date.now();
    expect(await processOneDelivery(d, fetchImpl)).toBe(true);
    const after = await reload(row.id);
    expect(after.status).toBe("pending");
    expect(after.attempts).toBe(1);
    expect(after.lastStatusCode).toBe(503);
    expect(after.lastError).toBe("HTTP 503");
    expect(after.deliveredAt).toBeNull();
    const delay = after.nextAttemptAt.getTime() - before;
    expect(delay).toBeGreaterThanOrEqual(29_000);
    expect(delay).toBeLessThan(35_000);
    expect(await outcomeCounts()).toEqual({ retry: 1 });

    expect(await processOneDelivery(d, fetchImpl)).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("records a thrown fetch error with a null status code", async () => {
    const { orgId } = await seedOrg(db);
    await seedEndpoint(orgId);
    const { row } = await enqueue(orgId);
    const { fetchImpl } = fakeFetch(async () => {
      throw new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") });
    });
    expect(await processOneDelivery(deps(), fetchImpl)).toBe(true);
    const after = await reload(row.id);
    expect(after.status).toBe("pending");
    expect(after.lastStatusCode).toBeNull();
    expect(after.lastError).toBe("TypeError: fetch failed: ECONNREFUSED");
  });

  it("marks the delivery failed once MAX_ATTEMPTS are exhausted", async () => {
    const { orgId } = await seedOrg(db);
    await seedEndpoint(orgId);
    const { row } = await enqueue(orgId);
    const { fetchImpl } = fakeFetch(async () => new Response(null, { status: 500 }));
    const d = deps();

    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      await db
        .update(webhookDeliveries)
        .set({ nextAttemptAt: new Date(0) })
        .where(eq(webhookDeliveries.id, row.id));
      expect(await processOneDelivery(d, fetchImpl)).toBe(true);
      const after = await reload(row.id);
      expect(after.attempts).toBe(i);
      expect(after.status).toBe(i < MAX_ATTEMPTS ? "pending" : "failed");
    }
    expect(fetchImpl).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(await outcomeCounts()).toEqual({ retry: MAX_ATTEMPTS - 1, failed: 1 });

    await db
      .update(webhookDeliveries)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(webhookDeliveries.id, row.id));
    expect(await processOneDelivery(d, fetchImpl)).toBe(false);
    expect((await reload(row.id)).lastError).toBe("HTTP 500");
  });

  it("reports exactly the delivery outcomes the telemetry catalog declares", async () => {
    const { orgId } = await seedOrg(db);
    await seedEndpoint(orgId);
    const { row } = await enqueue(orgId);
    const d = deps();
    const failing = fakeFetch(async () => new Response(null, { status: 500 }));
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      await db
        .update(webhookDeliveries)
        .set({ nextAttemptAt: new Date(0) })
        .where(eq(webhookDeliveries.id, row.id));
      await processOneDelivery(d, failing.fetchImpl);
    }
    await enqueueWebhookEvent(db, orgId, "call.completed", { callId: "c2" });
    const ok = fakeFetch(async () => new Response("ok", { status: 200 }));
    expect(await processOneDelivery(d, ok.fetchImpl)).toBe(true);
    expect(Object.keys(await outcomeCounts()).sort()).toEqual([...DELIVERY_OUTCOMES].sort());
  });

  it("skips deliveries whose endpoint has been deactivated", async () => {
    const { orgId } = await seedOrg(db);
    const endpoint = await seedEndpoint(orgId);
    const { row } = await enqueue(orgId);
    await db
      .update(webhookEndpoints)
      .set({ active: false })
      .where(eq(webhookEndpoints.id, endpoint.id));
    const { fetchImpl } = fakeFetch(async () => new Response(null, { status: 200 }));

    expect(await processOneDelivery(deps(), fetchImpl)).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await reload(row.id)).attempts).toBe(0);
  });

  it("delivers a fresh delivery when the process clock is behind the host clock", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() - 60 * 60_000);
      const { orgId } = await seedOrg(db);
      await seedEndpoint(orgId);
      const { row } = await enqueue(orgId);
      const { fetchImpl } = fakeFetch(async () => new Response("ok", { status: 200 }));

      expect(await processOneDelivery(deps(), fetchImpl)).toBe(true);
      expect((await reload(row.id)).status).toBe("delivered");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not pick up deliveries that are not yet due", async () => {
    const { orgId } = await seedOrg(db);
    await seedEndpoint(orgId);
    const { row } = await enqueue(orgId);
    await db
      .update(webhookDeliveries)
      .set({ nextAttemptAt: new Date(Date.now() + 60_000) })
      .where(eq(webhookDeliveries.id, row.id));
    const { fetchImpl } = fakeFetch(async () => new Response(null, { status: 200 }));
    expect(await processOneDelivery(deps(), fetchImpl)).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("delivers a signed envelope and marks the row delivered", async () => {
    const { orgId } = await seedOrg(db);
    await seedEndpoint(orgId);
    const { count, row } = await enqueue(orgId, { callId: "c1", status: "completed" });
    expect(count).toBe(1);
    const { fetchImpl, captured } = fakeFetch(async () => new Response(null, { status: 200 }));
    const d = deps();

    const clock = vi.spyOn(Date, "now").mockReturnValue(1_772_636_400_000);
    try {
      expect(await processOneDelivery(d, fetchImpl)).toBe(true);
    } finally {
      clock.mockRestore();
    }
    const after = await reload(row.id);
    expect(after.status).toBe("delivered");
    expect(after.attempts).toBe(1);
    expect(after.lastStatusCode).toBe(200);
    expect(after.lastError).toBeNull();
    expect(after.deliveredAt).toBeInstanceOf(Date);
    expect(await outcomeCounts()).toEqual({ delivered: 1 });

    const [req] = captured;
    expect(req?.url).toBe("https://pm.example.com/tangerine");
    expect(req?.headers["X-Tangerine-Event"]).toBe("call.completed");
    expect(req?.headers["X-Tangerine-Delivery"]).toBe(row.id);
    expect(JSON.parse(req?.body ?? "")).toEqual({
      id: row.id,
      type: "call.completed",
      createdAt: row.createdAt.toISOString(),
      data: { callId: "c1", status: "completed" },
    });
    if (!req) throw new Error("expected a captured webhook");
    const mac = createHmac("sha256", SECRET).update(`1772636400.${req.body}`).digest("hex");
    const signature = req.headers["X-Tangerine-Signature"];
    expect(signature).toBe(`t=1772636400,v1=${mac}`);
    expect(verifySignature(SECRET, `${req.body} `, signature ?? "", 1_772_636_400)).toBe(false);

    expect(await processOneDelivery(d, fetchImpl)).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("delivers exactly once when two workers race for one row", async () => {
    const { orgId } = await seedOrg(db);
    await seedEndpoint(orgId);
    const { row } = await enqueue(orgId);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { fetchImpl } = fakeFetch(async () => {
      await gate;
      return new Response(null, { status: 200 });
    });
    const d = deps();

    const a = processOneDelivery(d, fetchImpl);
    const b = processOneDelivery(d, fetchImpl);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    const leased = await reload(row.id);
    expect(leased.status).toBe("pending");
    expect(leased.attempts).toBe(1);
    expect(leased.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + LEASE_MS - 5000);
    release();

    const results = await Promise.all([a, b]);
    expect(results.sort()).toEqual([false, true]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((await reload(row.id)).status).toBe("delivered");
  });

  it("runs as a loop until aborted", async () => {
    const { orgId } = await seedOrg(db);
    await seedEndpoint(orgId);
    await enqueueWebhookEvent(db, orgId, "call.triaged", { callId: "c1" });
    await enqueueWebhookEvent(db, orgId, "work_order.created", { workOrderId: "w1" });
    const { fetchImpl } = fakeFetch(async () => new Response(null, { status: 200 }));
    const controller = new AbortController();

    const done = startWebhookWorker(deps(), { pollMs: 20, signal: controller.signal, fetchImpl });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    controller.abort();
    await done;

    const rows = await db.select().from(webhookDeliveries);
    expect(rows.map((r) => r.status)).toEqual(["delivered", "delivered"]);
  });
});
