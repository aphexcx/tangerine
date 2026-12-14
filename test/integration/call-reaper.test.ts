import { eq, sql } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { reapStaleCalls, startCallReaper } from "../../src/calls/reaper.js";
import { CallStore } from "../../src/calls/store.js";
import { calls, webhookDeliveries, webhookEndpoints } from "../../src/db/schema.js";
import { createMetrics } from "../../src/metrics.js";
import { enqueueCallCompleted } from "../../src/webhooks/enqueue.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const callStore = new CallStore(db);
const deps = () => ({ callStore, log: pino({ level: "silent" }), metrics: createMetrics() });

const HOUR_MS = 3_600_000;

async function seedInProgress(sid: string, ageHours: number, orgId: string, propertyId: string) {
  const call = await callStore.createInbound({
    orgId,
    propertyId,
    twilioCallSid: sid,
    fromNumber: "+15550000001",
    toNumber: "+15550001000",
  });
  await callStore.appendTurn(call.id, { role: "caller", content: "The heat is out." });
  await db
    .update(calls)
    .set({ startedAt: new Date(Date.now() - ageHours * 3_600_000) })
    .where(eq(calls.id, call.id));
  return call;
}

describe("reapStaleCalls", () => {
  it("closes calls whose status callback never came, so they get triaged and emit call.completed", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    await db.insert(webhookEndpoints).values({
      orgId,
      url: "https://example.test/hook",
      secret: "s",
      events: ["call.completed"],
    });
    const stale = await seedInProgress("CA300", 7, orgId, propertyId);
    const live = await seedInProgress("CA301", 1, orgId, propertyId);
    await db.update(calls).set({ triageStatus: "completed" }).where(eq(calls.id, stale.id));
    const entries: Array<Record<string, unknown>> = [];
    const logger = pino({}, { write: (line) => entries.push(JSON.parse(line)) });

    expect(await reapStaleCalls({ ...deps(), log: logger }, 6 * HOUR_MS)).toBe(1);
    expect(entries.filter((entry) => entry.machine === "triage")).toEqual([
      expect.objectContaining({
        id: stale.id,
        from: "completed",
        event: "close",
        to: "pending",
        actor: "call-reaper",
      }),
    ]);

    const closed = await callStore.findById(stale.id);
    expect(closed?.status).toBe("completed");
    expect(closed?.durationSeconds).toBeNull();
    expect(closed?.endedAt).not.toBeNull();
    expect(closed?.triageStatus).toBe("pending");
    expect((await callStore.findById(live.id))?.status).toBe("in_progress");

    const deliveries = await db.select().from(webhookDeliveries);
    expect(
      deliveries.map((d) => [d.eventType, (d.payload as { call: { id: string } }).call.id]),
    ).toEqual([["call.completed", stale.id]]);

    const claimed = await db.transaction((tx) => callStore.claimForTriage(tx));
    expect(claimed?.id).toBe(stale.id);

    expect(await reapStaleCalls(deps(), 6 * HOUR_MS)).toBe(0);
    expect(await callStore.close("CA300", "failed", 1)).toBeNull();
  });

  it("runs as a loop and stops on abort", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const stale = await seedInProgress("CA302", 7, orgId, propertyId);
    const controller = new AbortController();
    const done = startCallReaper(deps(), {
      signal: controller.signal,
      pollMs: 20,
      staleAfterMs: 6 * HOUR_MS,
    });
    const deadline = Date.now() + 10_000;
    while ((await callStore.findById(stale.id))?.status !== "completed") {
      if (Date.now() > deadline) throw new Error("reaper did not close the call");
      await new Promise((r) => setTimeout(r, 25));
    }
    controller.abort();
    await expect(done).resolves.toBeUndefined();
  });
  it("rolls the reaper's close back when its call.completed delivery cannot be stored", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    await db.insert(webhookEndpoints).values({
      orgId,
      url: "https://example.test/hook",
      secret: "s",
      events: ["call.completed"],
    });
    const stale = await seedInProgress("CA303", 7, orgId, propertyId);
    await db.run(
      sql.raw(
        `create trigger refuse_call_completed before insert on webhook_deliveries begin
           select raise(abort, 'delivery refused');
         end`,
      ),
    );
    let reaped: unknown;
    try {
      reaped = await reapStaleCalls(deps(), 6 * HOUR_MS).catch((err: unknown) => err);
    } finally {
      await db.run(sql.raw("drop trigger if exists refuse_call_completed"));
    }
    expect((await callStore.findById(stale.id))?.status).toBe("in_progress");
    expect(reaped).toBeInstanceOf(Error);
  });

  it("leaves a call the status callback closed after the scan as the callback recorded it", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const stale = await seedInProgress("CA304", 7, orgId, propertyId);
    const scanned = await callStore.findStaleInProgress(6 * HOUR_MS);
    expect(scanned.map((call) => call.id)).toEqual([stale.id]);
    expect(await callStore.close("CA304", "completed", 42)).not.toBeNull();
    const store = Object.assign(Object.create(callStore) as CallStore, {
      findStaleInProgress: async () => scanned,
    });

    expect(await reapStaleCalls({ ...deps(), callStore: store }, 6 * HOUR_MS)).toBe(0);
    expect((await callStore.findById(stale.id))?.durationSeconds).toBe(42);
  });

  it("closes a stale call once when the status callback races the reaper", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    await db.insert(webhookEndpoints).values({
      orgId,
      url: "https://example.test/hook",
      secret: "s",
      events: ["call.completed"],
    });
    await seedInProgress("CA305", 7, orgId, propertyId);

    const [reaped, callback] = await Promise.all([
      reapStaleCalls(deps(), 6 * HOUR_MS),
      callStore.close("CA305", "completed", 42, (tx, c) =>
        enqueueCallCompleted(tx, c).then(() => undefined),
      ),
    ]);

    expect(reaped + (callback ? 1 : 0)).toBe(1);
    expect(await db.select().from(webhookDeliveries)).toHaveLength(1);
  });
});
