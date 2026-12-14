import { AsyncLocalStorage } from "node:async_hooks";
import { Writable } from "node:stream";
import { eq, sql } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelRequestRecord } from "../../src/agent/physical-call.js";
import { buildTools } from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { StaleLeaseError } from "../../src/calls/fence.js";
import { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import {
  callLeases,
  callModelRequests,
  calls,
  properties,
  workOrders,
} from "../../src/db/schema.js";
import { SqliteCallLeases } from "../../src/retell/lease.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const fenceHook = vi.hoisted(() => ({ afterCheck: null as (() => void) | null }));

vi.mock("../../src/calls/fence.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/calls/fence.js")>();
  return {
    ...actual,
    assertFence: async (...args: Parameters<typeof actual.assertFence>) => {
      await actual.assertFence(...args);
      fenceHook.afterCheck?.();
    },
  };
});

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => {
  fenceHook.afterCheck = null;
  return truncateAll(db);
});

const CALL_SID = "CA00000000000000000000000000000f1";

async function seed() {
  const { orgId, propertyId } = await seedOrg(db);
  const refusals = { count: 0 };
  const store = new CallStore(db, {
    callsStarted: { add: () => undefined },
    handoffs: { add: () => undefined },
    callerRecognition: { add: () => undefined },
    callerLookupSeconds: { record: () => undefined },
    leaseFenceRejected: {
      add: () => {
        refusals.count += 1;
      },
    },
  } as unknown as NonNullable<ConstructorParameters<typeof CallStore>[1]>);
  const call = await store.createInbound({
    orgId,
    propertyId,
    twilioCallSid: CALL_SID,
    fromNumber: "+15559990000",
    toNumber: "+15550001000",
  });
  const property = await db.query.properties.findFirst({ where: eq(properties.id, propertyId) });
  if (!property) throw new Error("no property");
  const context = (fence: CallContext["fence"]): CallContext => ({
    callId: call.id,
    identityEpoch: call.identityEpoch ?? undefined,
    callSid: CALL_SID,
    orgId,
    property,
    resident: null,
    unit: null,
    openWorkOrders: [],
    recognition: { tier: "anonymous", reason: "disabled" },
    channel: "voice",
    profile: profileFor("voice"),
    callerVerified: false,
    priorTurns: [],
    fromNumber: call.fromNumber,
    startedAt: call.startedAt,
    ...(fence ? { fence } : {}),
  });
  const logged: string[] = [];
  const tools = (fence: CallContext["fence"], over: Partial<CallContext> = {}) =>
    buildTools({
      db,
      callStore: store,
      ctx: { ...context(fence), ...over },
      log: pino(
        { level: "error" },
        new Writable({
          write(chunk, _encoding, callback) {
            logged.push(String(chunk));
            callback();
          },
        }),
      ),
    });
  const escalate = (fence: CallContext["fence"]) =>
    tools(fence, { property: { ...property, emergencyContactPhone: null } }).run(
      "escalate_emergency",
      {
        summary: "Burst pipe flooding the bathroom.",
        category: "plumbing",
        emergency_type: "property",
        callback_number: null,
      },
    );
  return { orgId, propertyId, property, call, store, tools, escalate, logged, refusals };
}

async function expire(callId: string) {
  await db
    .update(callLeases)
    .set({ expiresAt: new Date(0) })
    .where(eq(callLeases.callId, callId));
}

/**
 * Takes the lease over the instant a work order is inserted: the point the escalation's two writes
 * used to sit either side of. The bump is what `SqliteCallLeases.acquire` does from another
 * replica, and a trigger is the only way to land it inside a transaction that holds the write lock.
 */
async function takeOverOnWorkOrderInsert(callId: string) {
  await db.run(
    sql.raw(
      `create trigger takeover_after_work_order_insert after insert on work_orders begin
         update call_leases set generation = generation + 1 where call_id = '${callId}';
       end`,
    ),
  );
}

async function dropTakeoverTrigger() {
  await db.run(sql.raw("drop trigger if exists takeover_after_work_order_insert"));
}

const orders = (callId: string) =>
  db.select().from(workOrders).where(eq(workOrders.callId, callId));

describe("generation lease fencing", () => {
  it("refuses a turn from the holder the lease moved past", async () => {
    const { call, store } = await seed();
    const leases = new SqliteCallLeases(db);
    const first = await leases.acquire(call.id);
    if (!first) throw new Error("no lease");
    await store.appendTurn(call.id, { role: "caller", content: "my sink leaks" }, first.fence);

    await expire(call.id);
    const second = await leases.acquire(call.id);
    if (!second) throw new Error("no second lease");
    expect(second.fence.token).toBe(first.fence.token + 1);

    await expect(
      store.appendTurn(call.id, { role: "caller", content: "stale" }, first.fence),
    ).rejects.toBeInstanceOf(StaleLeaseError);
    await expect(
      store.recordHandoff(call.id, "emergency", { stale: true }, first.fence),
    ).rejects.toBeInstanceOf(StaleLeaseError);

    const current = await store.appendTurn(
      call.id,
      { role: "caller", content: "current" },
      second.fence,
    );
    expect(current.content).toBe("current");
    const [row] = await db.select().from(calls).where(eq(calls.id, call.id));
    expect(row?.handoffReason).toBeNull();
  });

  it("records the model requests of a holder the lease moved past, while refusing its turns", async () => {
    const { call, store, refusals } = await seed();
    const leases = new SqliteCallLeases(db);
    const first = await leases.acquire(call.id);
    if (!first) throw new Error("no lease");
    await expire(call.id);
    const second = await leases.acquire(call.id);
    if (!second) throw new Error("no second lease");

    await expect(
      store.appendTurn(call.id, { role: "agent", content: "stale answer" }, first.fence),
    ).rejects.toBeInstanceOf(StaleLeaseError);
    const request: ModelRequestRecord = {
      responseId: 4,
      iteration: 0,
      purpose: "answer",
      raceId: null,
      used: true,
      model: "claude-sonnet-5-5",
      workflowId: null,
      startedAt: new Date("2026-11-18T09:00:00.000Z"),
      startMs: 10,
      firstEventMs: 300,
      firstTextMs: 320,
      endMs: 700,
      outcome: "ok",
      stopReason: "end_turn",
      retries: 0,
      spokenChars: 12,
      inputTokens: 900,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      usageStatus: "complete",
      providerRequestId: "req_stale_holder",
    };
    await store.recordModelRequest(call.id, request);

    expect(refusals.count).toBe(1);
    const recorded = await db
      .select()
      .from(callModelRequests)
      .where(eq(callModelRequests.callId, call.id));
    expect(recorded).toEqual([
      expect.objectContaining({ providerRequestId: "req_stale_holder", outputTokens: 20 }),
    ]);
  });

  it("keeps the generation climbing after a release so a reopened lease cannot reuse a token", async () => {
    const { call } = await seed();
    const leases = new SqliteCallLeases(db);
    const first = await leases.acquire(call.id);
    if (!first) throw new Error("no lease");
    await first.release();

    const [kept] = await db.select().from(callLeases).where(eq(callLeases.callId, call.id));
    expect(kept?.generation).toBe(first.fence.token);
    expect(kept?.expiresAt.getTime()).toBe(0);

    const again = await leases.acquire(call.id);
    if (!again) throw new Error("no reopened lease");
    expect(again.fence.token).toBe(first.fence.token + 1);
  });

  it("refuses a second holder while the lease is live and admits one once it expires", async () => {
    const { call } = await seed();
    const leases = new SqliteCallLeases(db);
    const first = await leases.acquire(call.id);
    if (!first) throw new Error("no lease");
    expect(await leases.acquire(call.id)).toBeNull();
    await expire(call.id);
    const next = await leases.acquire(call.id);
    expect(next?.fence.token).toBe(first.fence.token + 1);
    await next?.release();
  });

  it("keeps the lease through a renewal that throws and loses it only to a renewal that matches no row", async () => {
    const { call } = await seed();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const lease = await new SqliteCallLeases(db).acquire(call.id);
      if (!lease) throw new Error("no lease");
      const lost = vi.fn();
      lease.onLost(lost);
      const update = vi.spyOn(db, "update").mockImplementationOnce(
        () =>
          ({
            set: () => ({
              where: () => ({ returning: () => Promise.reject(new Error("database is locked")) }),
            }),
          }) as never,
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(update).toHaveBeenCalledTimes(1);
      expect(lost).not.toHaveBeenCalled();
      update.mockRestore();

      await db
        .update(callLeases)
        .set({ owner: "another replica" })
        .where(eq(callLeases.callId, call.id));
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => expect(lost).toHaveBeenCalledTimes(1));
      await lease.release();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a second holder while the lease is live and admits one once the lease has expired", async () => {
    const { call } = await seed();
    const leases = new SqliteCallLeases(db);
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      const first = await leases.acquire(call.id);
      if (!first) throw new Error("no lease");
      vi.setSystemTime(Date.now() + 29_000);
      expect(await leases.acquire(call.id)).toBeNull();
      vi.setSystemTime(Date.now() + 1_000);
      const second = await leases.acquire(call.id);
      expect(second?.fence.token).toBe(first.fence.token + 1);
      await second?.release();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a live holder's lease past the TTL on its heartbeat, so a second acquire still fails", async () => {
    const { call } = await seed();
    const leases = new SqliteCallLeases(db);
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      const first = await leases.acquire(call.id);
      if (!first) throw new Error("no lease");
      await vi.advanceTimersByTimeAsync(45_000);
      expect(await leases.acquire(call.id)).toBeNull();
      await first.release();
      const next = await leases.acquire(call.id);
      expect(next?.fence.token).toBe(first.fence.token + 1);
      await next?.release();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a lease for a call that has no row", async () => {
    await expect(new SqliteCallLeases(db).acquire(crypto.randomUUID())).rejects.toMatchObject({
      cause: expect.objectContaining({
        message: expect.stringContaining("FOREIGN KEY constraint failed"),
      }),
    });
    expect(await db.select().from(callLeases)).toEqual([]);
  });

  it("refuses a stale transcript sync and a stale finalize", async () => {
    const { call, store } = await seed();
    const leases = new SqliteCallLeases(db);
    const first = await leases.acquire(call.id);
    if (!first) throw new Error("no lease");
    await expire(call.id);
    const second = await leases.acquire(call.id);
    if (!second) throw new Error("no second lease");

    await expect(store.syncRetellTranscript(call.id, [], first.fence)).rejects.toBeInstanceOf(
      StaleLeaseError,
    );
    await expect(
      store.finalizeRetellCall(
        call.id,
        { status: "completed", endedAt: new Date(), durationSeconds: null, turns: [] },
        first.fence,
      ),
    ).rejects.toBeInstanceOf(StaleLeaseError);

    await expect(store.syncRetellTranscript(call.id, [], second.fence)).rejects.toThrow(
      "Retell call not found",
    );
  });

  it("refuses a tool write from a session that lost the lease, and admits the current one", async () => {
    const { call, tools, logged, refusals } = await seed();
    const leases = new SqliteCallLeases(db);
    const first = await leases.acquire(call.id);
    if (!first) throw new Error("no lease");
    await expire(call.id);
    const second = await leases.acquire(call.id);
    if (!second) throw new Error("no second lease");

    const stale = await tools(first.fence).run("create_work_order", {
      title: "Fix leaking sink",
      description: "Kitchen sink drips under the cabinet",
      category: "plumbing",
      priority: "routine",
      access_notes: null,
    });
    expect(stale.isError).toBe(true);
    expect(logged.join("")).toContain("no longer on lease generation");
    expect(await db.select().from(workOrders)).toEqual([]);
    expect(refusals.count).toBe(1);

    const current = await tools(second.fence).run("create_work_order", {
      title: "Fix leaking sink",
      description: "Kitchen sink drips under the cabinet",
      category: "plumbing",
      priority: "routine",
      access_notes: null,
    });
    expect(current.isError).toBe(false);
    const rows = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(rows).toHaveLength(1);
    expect(refusals.count).toBe(1);
  });

  it("commits the escalation's work order and callback flag together", async () => {
    const { call, escalate, refusals } = await seed();
    const leases = new SqliteCallLeases(db);
    const first = await leases.acquire(call.id);
    if (!first) throw new Error("no lease");

    const escalated = await escalate(first.fence);

    expect(escalated.isError).toBe(false);
    expect(await orders(call.id)).toHaveLength(1);
    const [row] = await db.select().from(calls).where(eq(calls.id, call.id));
    expect(row?.pendingEmergencyCallback).toBe(true);
    expect(refusals.count).toBe(0);
  });

  it("keeps the pair together when the lease moves at the write, refusing neither", async () => {
    const { call, escalate, refusals } = await seed();
    const leases = new SqliteCallLeases(db);
    const first = await leases.acquire(call.id);
    if (!first) throw new Error("no lease");

    await takeOverOnWorkOrderInsert(call.id);
    try {
      const escalated = await escalate(first.fence);
      expect(escalated.isError).toBe(false);
    } finally {
      await dropTakeoverTrigger();
    }

    expect(await orders(call.id)).toHaveLength(1);
    const [row] = await db.select().from(calls).where(eq(calls.id, call.id));
    expect(row?.pendingEmergencyCallback).toBe(true);
    expect(refusals.count).toBe(0);
  });

  it("refuses the whole escalation when the lease moved before it ran, landing neither write", async () => {
    const { call, escalate } = await seed();
    const leases = new SqliteCallLeases(db);
    const first = await leases.acquire(call.id);
    if (!first) throw new Error("no lease");
    await expire(call.id);
    const second = await leases.acquire(call.id);
    if (!second) throw new Error("no second lease");

    const stale = await escalate(first.fence);
    expect(stale.isError).toBe(true);
    expect(await db.select().from(workOrders)).toEqual([]);
    const [row] = await db.select().from(calls).where(eq(calls.id, call.id));
    expect(row?.pendingEmergencyCallback).toBe(false);
    expect(row?.handoffReason).toBeNull();
  });
  it("lands a fenced write before another holder can take the lease the check confirmed", async () => {
    const { call, tools } = await seed();
    const leases = new SqliteCallLeases(db);
    const first = await leases.acquire(call.id);
    if (!first) throw new Error("no lease");
    const outsideTransaction = AsyncLocalStorage.snapshot();
    let ordersWhenLeaseMoved: Promise<number> | undefined;
    fenceHook.afterCheck = () => {
      fenceHook.afterCheck = null;
      ordersWhenLeaseMoved = outsideTransaction(() =>
        db.transaction(async (tx) => {
          await tx
            .update(callLeases)
            .set({ generation: sql`${callLeases.generation} + 1` })
            .where(eq(callLeases.callId, call.id));
          return (await tx.select().from(workOrders).where(eq(workOrders.callId, call.id))).length;
        }),
      );
    };

    const written = await tools(first.fence).run("create_work_order", {
      title: "Fix leaking sink",
      description: "Kitchen sink drips under the cabinet",
      category: "plumbing",
      priority: "routine",
      access_notes: null,
    });

    expect(written.isError).toBe(false);
    expect(await ordersWhenLeaseMoved).toBe(1);
  });
});
