import { logs } from "@opentelemetry/api";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallStore, TRIAGE_LEASE_MS } from "../../src/calls/store.js";
import { closeTextConversation } from "../../src/channels/store.js";
import {
  callEmergencyIntents,
  calls,
  residents,
  smsNumbers,
  units,
  workOrders,
} from "../../src/db/schema.js";
import type { CallerRecognition } from "../../src/integrations/pms/recognition.js";
import { createMetrics } from "../../src/metrics.js";
import { configureUsage, resetUsage } from "../../src/telemetry/usage.js";
import { installOtelMetrics } from "../fakes/otel-metrics.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const peer = testDb();
afterAll(() => sqlite.close());
afterAll(() => peer.sqlite.close());
beforeEach(() => truncateAll(db));
afterEach(() => vi.useRealTimers());

function dbNow(): number {
  return Date.now();
}

async function seedCall(sid: string) {
  const { orgId, propertyId } = await seedOrg(db);
  const store = new CallStore(db);
  const call = await store.createInbound({
    orgId,
    propertyId,
    twilioCallSid: sid,
    fromNumber: "+15550000001",
    toNumber: "+15550001000",
  });
  return { store, call };
}

describe("CallStore", () => {
  it("logs only committed changes to the emergency callback barrier", async () => {
    const { store, call } = await seedCall("CA-barrier-transitions");
    const info = vi.fn();
    const log = { info } as unknown as import("../../src/logger.js").Logger;
    const escalate = (needsCallback: boolean) =>
      store.recordEmergencyEscalation(call.id, undefined, {
        log,
        write: async () => null,
        disposition: () => ({ needsCallback }),
      });
    await escalate(true);
    await escalate(true);
    await escalate(false);
    expect(info).toHaveBeenCalledTimes(2);
    expect(info.mock.calls.map(([fields]) => fields)).toEqual([
      {
        machine: "emergency",
        id: call.id,
        from: "clear",
        event: "callback_required",
        to: "pending",
        actor: "escalate_emergency",
      },
      {
        machine: "emergency",
        id: call.id,
        from: "pending",
        event: "callback_not_required",
        to: "clear",
        actor: "escalate_emergency",
      },
    ]);
    await expect(
      store.recordEmergencyEscalation(call.id, undefined, {
        log,
        write: async () => {
          throw new Error("rollback");
        },
        disposition: () => ({ needsCallback: true }),
      }),
    ).rejects.toThrow("rollback");
    expect(info).toHaveBeenCalledTimes(2);
    expect((await store.findById(call.id))?.pendingEmergencyCallback).toBe(false);
    await expect(
      db.transaction(async () => {
        await escalate(true);
        throw new Error("outer rollback");
      }),
    ).rejects.toThrow("outer rollback");
    expect(info).toHaveBeenCalledTimes(2);
    expect((await store.findById(call.id))?.pendingEmergencyCallback).toBe(false);
    await store.recordEmergencyEscalation(call.id, undefined, {
      log,
      write: async (tx) => {
        await tx.update(calls).set({ pendingEmergencyCallback: true }).where(eq(calls.id, call.id));
      },
      disposition: () => ({ needsCallback: true }),
    });
    expect(info).toHaveBeenCalledTimes(3);
    expect(info.mock.calls[2]?.[0]).toMatchObject({
      from: "clear",
      to: "pending",
      event: "callback_required",
    });
  });
  it.each(["pending", "running", "completed", "failed", "skipped"] as const)(
    "closes an in-progress call with triage %s by resetting only its status and retry time",
    async (triageStatus) => {
      const { store, call } = await seedCall("CA-odd-triage");
      await db
        .update(calls)
        .set({
          triageStatus,
          triageAttempts: 7,
          triageError: "old error",
          summary: "old summary",
          triageNextAttemptAt: null,
        })
        .where(eq(calls.id, call.id));
      const before = Date.now();
      const closed = await store.close("CA-odd-triage", "completed", 10);
      expect(closed).toMatchObject({
        triageStatus: "pending",
        triageAttempts: 7,
        triageError: "old error",
        summary: "old summary",
      });
      expect(closed?.triageNextAttemptAt?.getTime()).toBeGreaterThanOrEqual(before);
      expect(await store.close("CA-odd-triage", "completed", 10)).toBeNull();
    },
  );

  it("preserves a committed Twilio emergency callback across relay errors and ordinary endings", async () => {
    const { store, call } = await seedCall("CA-emergency");
    const data = { emergencyType: "property", callbackNumber: "+15551234567" };
    await store.recordHandoff(call.id, "emergency", data);
    await store.recordHandoff(call.id, "agent_error", { detail: "upstream failed" });
    await store.recordHandoff(call.id, "resolved", { farewell: "Goodbye" });
    expect(await store.findById(call.id)).toMatchObject({
      handoffReason: "emergency",
      handoffData: data,
    });
  });

  it("counts one handoff once when the relay and the action callback report the same reason", async () => {
    const otel = installOtelMetrics();
    const { orgId, propertyId } = await seedOrg(db);
    const store = new CallStore(db, createMetrics(otel.meter));
    const call = await store.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA-handoff-twice",
      fromNumber: "+15550000001",
      toNumber: "+15550001000",
    });
    const data = { detail: "caller asked for a callback" };
    await store.recordHandoff(call.id, "callback", data);
    await store.recordHandoff(call.id, "callback", data);
    await otel.collect();
    expect(await otel.counter("tangerine.conversation.handoff", { reason: "callback" })).toBe(1);
    expect(
      await otel.counter("tangerine.calls.started", { channel: "voice", provider: "twilio" }),
    ).toBe(1);
    await otel.shutdown();
  });

  it("counts an emergency the tool raised once, when the session then ends the call", async () => {
    const otel = installOtelMetrics();
    const { orgId, propertyId } = await seedOrg(db);
    const store = new CallStore(db, createMetrics(otel.meter));
    const call = await store.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA-emergency-tool",
      fromNumber: "+15550000001",
      toNumber: "+15550001000",
    });
    const data = { summary: "Gas smell", workOrderId: "wo_1", emergencyType: "gas" };
    await store.recordEmergencyEscalation(call.id, undefined, {
      write: async (tx) => {
        await tx
          .update(calls)
          .set({ handoffReason: "emergency", handoffData: data })
          .where(eq(calls.id, call.id));
        return data;
      },
      disposition: () => ({ needsCallback: true }),
    });
    await store.recordHandoff(call.id, "emergency", data);
    await otel.collect();
    expect(await otel.counter("tangerine.conversation.handoff", { reason: "emergency" })).toBe(1);
    await otel.shutdown();
  });

  it("creates an inbound call idempotently and matches the resident by caller id", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const store = new CallStore(db);
    const [unit] = await db.insert(units).values({ propertyId, label: "4B" }).returning();
    await db
      .insert(residents)
      .values({ orgId, unitId: unit?.id, name: "Sam", phone: "+15551234567" });

    const property = await store.findPropertyByPhone("+15550001000");
    expect(property?.id).toBe(propertyId);

    const first = await store.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA1",
      fromNumber: "+15551234567",
      toNumber: "+15550001000",
    });
    const second = await store.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA1",
      fromNumber: "+15551234567",
      toNumber: "+15550001000",
    });
    expect(second.id).toBe(first.id);
    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(first.unitId).toBe(unit?.id);

    const ctx = await store.loadContext(first.id);
    expect(ctx?.resident?.name).toBe("Sam");
    expect(ctx?.unit?.label).toBe("4B");
  });

  it("appends turns in order and truncates on interrupt", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const store = new CallStore(db);
    const call = await store.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA2",
      fromNumber: "+15550000001",
      toNumber: "+15550001000",
    });
    await store.appendTurn(call.id, { role: "caller", content: "My sink is leaking" });
    const agent = await store.appendTurn(call.id, {
      role: "agent",
      content: "I can help with that. First,",
    });
    await store.truncateTurn(agent.id, "I can help");
    const turns = await store.listTurns(call.id);
    expect(turns.map((t) => [t.seq, t.role, t.content, t.interrupted])).toEqual([
      [0, "caller", "My sink is leaking", false],
      [1, "agent", "I can help", true],
    ]);
  });

  it("closes once, then claims for triage with skip locked", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const store = new CallStore(db);
    await store.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA3",
      fromNumber: "+15550000001",
      toNumber: "+15550001000",
    });
    const closed = await store.close("CA3", "completed", 42);
    expect(closed?.status).toBe("completed");
    expect(closed?.triageStatus).toBe("pending");
    expect(await store.close("CA3", "failed", 1)).toBeNull();

    const claimed = await db.transaction((tx) => store.claimForTriage(tx));
    expect(claimed?.twilioCallSid).toBe("CA3");
    expect(claimed?.triageStatus).toBe("running");
    expect(claimed?.triageAttempts).toBe(1);
    expect(await db.transaction((tx) => store.claimForTriage(tx))).toBeNull();

    if (!claimed) throw new Error("claim failed");
    expect(
      await store.finishTriage(claimed, { status: "failed", error: "boom", retryAfterMs: 0 }),
    ).toBe(true);
    const again = await db.transaction((tx) => store.claimForTriage(tx));
    expect(again?.triageAttempts).toBe(2);
    if (!again) throw new Error("claim failed");
    expect(await store.finishTriage(again, { status: "completed", summary: "done" })).toBe(true);
    expect((await store.findBySid("CA3"))?.summary).toBe("done");
  });

  it("appends concurrent turns without losing any", async () => {
    const { store, call } = await seedCall("CA3C");
    const n = 8;
    const results = await Promise.allSettled(
      Array.from({ length: n }, (_, i) =>
        store.appendTurn(call.id, { role: i % 2 ? "agent" : "caller", content: `turn ${i}` }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array(n).fill("fulfilled"));
    const turns = await store.listTurns(call.id);
    expect(turns.map((t) => t.seq)).toEqual(Array.from({ length: n }, (_, i) => i));
    expect(new Set(turns.map((t) => t.content)).size).toBe(n);
  });

  it("appends concurrent turns from two database connections without losing any", async () => {
    const { store, call } = await seedCall("CA3P");
    const other = new CallStore(peer.db);
    const n = 8;
    const results = await Promise.allSettled(
      Array.from({ length: n }, (_, i) =>
        (i % 2 ? other : store).appendTurn(call.id, {
          role: i % 2 ? "agent" : "caller",
          content: `turn ${i}`,
        }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array(n).fill("fulfilled"));
    const turns = await store.listTurns(call.id);
    expect(turns.map((t) => t.seq)).toEqual(Array.from({ length: n }, (_, i) => i));
    expect(new Set(turns.map((t) => t.content)).size).toBe(n);
  });

  it("stamps the triage due time on the database clock, not the app clock", async () => {
    const { store, call } = await seedCall("CA3D");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60_000);
    await store.close("CA3D", "completed", 10);
    const claimed = await db.transaction((tx) => store.claimForTriage(tx));
    expect(claimed?.id).toBe(call.id);

    const before = await dbNow();
    expect(
      await store.finishTriage(claimed ?? call, {
        status: "failed",
        error: "boom",
        retryAfterMs: 30_000,
      }),
    ).toBe(true);
    const retryAt = (await store.findBySid("CA3D"))?.triageNextAttemptAt?.getTime() ?? 0;
    expect(retryAt).toBeGreaterThanOrEqual(before + 30_000 - 1000);
    expect(retryAt).toBeLessThanOrEqual((await dbNow()) + 30_000 + 1000);
  });

  it("re-claims a running call once its lease expires", async () => {
    const { store, call } = await seedCall("CA3E");
    await store.close("CA3E", "completed", 10);
    const first = await db.transaction((tx) => store.claimForTriage(tx));
    expect(first?.triageStatus).toBe("running");
    const leaseUntil = first?.triageNextAttemptAt?.getTime() ?? 0;
    expect(leaseUntil).toBeGreaterThan((await dbNow()) + TRIAGE_LEASE_MS - 5000);

    expect(await db.transaction((tx) => store.claimForTriage(tx))).toBeNull();

    await db
      .update(calls)
      .set({ triageNextAttemptAt: new Date(Date.now() - 1_000) })
      .where(eq(calls.id, call.id));
    const second = await db.transaction((tx) => store.claimForTriage(tx));
    expect(second?.id).toBe(call.id);
    expect(second?.triageStatus).toBe("running");
    expect(second?.triageAttempts).toBe(2);
    if (!first || !second) throw new Error("claim failed");

    expect(await store.finishTriage(first, { status: "completed", summary: "stale" })).toBe(false);
    expect(
      await store.finishTriage(first, { status: "failed", error: "stale", retryAfterMs: 0 }),
    ).toBe(false);
    expect((await store.findBySid("CA3E"))?.triageStatus).toBe("running");
    expect(await store.finishTriage(second, { status: "completed", summary: "fresh" })).toBe(true);
    const after = await store.findBySid("CA3E");
    expect(after?.triageStatus).toBe("completed");
    expect(after?.summary).toBe("fresh");
  });

  it("lists stale in_progress calls on the database clock and ignores closed ones", async () => {
    const { store, call } = await seedCall("CA3F");
    const { orgId, propertyId } = await seedOrg(db, { phoneNumber: "+15550002000" });
    const fresh = await store.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA3G",
      fromNumber: "+15550000001",
      toNumber: "+15550002000",
    });
    const closed = await store.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA3H",
      fromNumber: "+15550000001",
      toNumber: "+15550002000",
    });
    await db
      .update(calls)
      .set({ startedAt: new Date(Date.now() - 7 * 3_600_000) })
      .where(eq(calls.id, call.id));
    await db
      .update(calls)
      .set({ startedAt: new Date(Date.now() - 7 * 3_600_000) })
      .where(eq(calls.id, closed.id));
    await store.close("CA3H", "completed", 5);

    const stale = await store.findStaleInProgress(6 * 3_600_000);
    expect(stale.map((c) => c.id)).toEqual([call.id]);
    expect(stale.map((c) => c.id)).not.toContain(fresh.id);
    expect(await store.findStaleInProgress(8 * 3_600_000)).toEqual([]);
  });

  it("never re-claims a call abandoned with a null retry time", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const store = new CallStore(db);
    await store.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA4",
      fromNumber: "+15550000001",
      toNumber: "+15550001000",
    });
    await store.close("CA4", "completed", 10);
    const claimed = await db.transaction((tx) => store.claimForTriage(tx));
    expect(claimed?.twilioCallSid).toBe("CA4");
    if (!claimed) throw new Error("claim failed");
    await store.finishTriage(claimed, { status: "failed", error: "refused", retryAfterMs: null });
    expect(await db.transaction((tx) => store.claimForTriage(tx))).toBeNull();
    expect((await store.findBySid("CA4"))?.triageStatus).toBe("failed");
  });

  it("claims a pending call whose retry time is null", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const store = new CallStore(db);
    const call = await store.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA5",
      fromNumber: "+15550000001",
      toNumber: "+15550001000",
    });
    await store.close("CA5", "completed", 10);
    await db.update(calls).set({ triageNextAttemptAt: null }).where(eq(calls.id, call.id));
    const claimed = await db.transaction((tx) => store.claimForTriage(tx));
    expect(claimed?.id).toBe(call.id);
  });

  it("rolls the close back when the onClosed hook fails", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const store = new CallStore(db);
    await store.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA6",
      fromNumber: "+15550000001",
      toNumber: "+15550001000",
    });
    await expect(
      store.close("CA6", "completed", 10, async () => {
        throw new Error("enqueue failed");
      }),
    ).rejects.toThrow("enqueue failed");
    expect((await store.findBySid("CA6"))?.status).toBe("in_progress");

    const seen: string[] = [];
    const closed = await store.close("CA6", "completed", 10, async (_tx, row) => {
      seen.push(row.status);
    });
    expect(closed?.status).toBe("completed");
    expect(seen).toEqual(["completed"]);
  });
  it("records the start and caller-ID facts once for every channel", async () => {
    const exporter = new InMemoryLogRecordExporter();
    const provider = new LoggerProvider({
      processors: [new SimpleLogRecordProcessor({ exporter })],
    });
    expect(logs.setGlobalLoggerProvider(provider)).toBe(true);
    configureUsage({ salt: null, enabled: true, logger: null });
    try {
      const { orgId, propertyId } = await seedOrg(db);
      const store = new CallStore(db);
      const twilioCall = {
        orgId,
        propertyId,
        twilioCallSid: "CA-facts",
        fromNumber: "+15550000001",
        toNumber: "+15550001000",
      };
      await store.createInbound(twilioCall);
      await store.createInbound(twilioCall);
      await store.createRetellInbound({
        orgId,
        propertyId,
        providerCallId: "call_facts",
        fromNumber: "+15550000002",
        toNumber: "+15550001000",
        startedAt: new Date(),
      });
      await store.createTextCall({
        orgId,
        propertyId,
        provider: "telnyx",
        providerCallId: "sms-facts",
        channel: "sms",
        fromNumber: "+15550000003",
        toNumber: "+15550001000",
      });
      await store.createTextCall({
        orgId,
        propertyId,
        provider: "web",
        providerCallId: "web-facts",
        channel: "web_chat",
        fromNumber: null,
        toNumber: null,
      });
      await provider.forceFlush();
      const facts = (name: string) =>
        exporter
          .getFinishedLogRecords()
          .filter((record) => record.eventName === name)
          .map((record) => record.attributes.channel)
          .sort();
      const channels = ["sms", "voice", "voice", "web_chat"];
      expect(facts("tangerine.call.started")).toEqual(channels);
      expect(facts("tangerine.caller.lookup")).toEqual(channels);
    } finally {
      resetUsage();
      logs.disable();
      await provider.shutdown();
    }
  });

  it("keeps the opening router out of a call with an emergency or a handoff", async () => {
    const { store, call } = await seedCall("CA-route");
    expect(await store.openingRoutable(call.id)).toBe(true);
    await db.update(calls).set({ pendingEmergencyCallback: true }).where(eq(calls.id, call.id));
    expect(await store.openingRoutable(call.id)).toBe(false);
    await db.update(calls).set({ pendingEmergencyCallback: false }).where(eq(calls.id, call.id));
    await db.insert(callEmergencyIntents).values({ callId: call.id, emergencyType: "fire" });
    expect(await store.openingRoutable(call.id)).toBe(false);
    await db.delete(callEmergencyIntents).where(eq(callEmergencyIntents.callId, call.id));
    await db.update(calls).set({ handoffReason: "emergency" }).where(eq(calls.id, call.id));
    expect(await store.openingRoutable(call.id)).toBe(false);
  });

  it("lets one text generation hold the lease at a time, and the next once it expires", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const store = new CallStore(db);
    const call = await store.createTextCall({
      orgId,
      propertyId,
      provider: "web",
      providerCallId: "web-generation-lease",
      channel: "web_chat",
      fromNumber: null,
      toNumber: null,
    });
    expect(await store.claimGenerationLease(call.id, "first", 60_000)).toBe(true);
    expect(await store.claimGenerationLease(call.id, "second", 60_000)).toBe(false);
    await db
      .update(calls)
      .set({ generationLeaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(calls.id, call.id));
    expect(await store.claimGenerationLease(call.id, "third", 60_000)).toBe(true);
  });

  it("moves a text conversation's last activity on every turn and on a touch", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const store = new CallStore(db);
    const call = await store.createTextCall({
      orgId,
      propertyId,
      provider: "web",
      providerCallId: "web-activity",
      channel: "web_chat",
      fromNumber: null,
      toNumber: null,
    });
    const stale = new Date(Date.now() - 3_600_000);
    const lastActivity = async () => {
      const [row] = await db
        .select({ at: calls.lastActivityAt })
        .from(calls)
        .where(eq(calls.id, call.id));
      return row?.at.getTime();
    };
    await db.update(calls).set({ lastActivityAt: stale }).where(eq(calls.id, call.id));
    await store.appendTurn(call.id, { role: "caller", content: "hello" });
    expect(await lastActivity()).toBeGreaterThan(stale.getTime());
    await db.update(calls).set({ lastActivityAt: stale }).where(eq(calls.id, call.id));
    await store.touchTextCall(call.id);
    expect(await lastActivity()).toBeGreaterThan(stale.getTime());
  });

  it("leaves the SMS number empty on voice and web chat calls at a property that has one", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    await db.insert(smsNumbers).values({
      orgId,
      propertyId,
      e164: "+15550007000",
      provider: "telnyx",
      messagingProfileId: "p",
    });
    const store = new CallStore(db);
    const voice = await store.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA-no-sms-number",
      fromNumber: "+15550000001",
      toNumber: "+15550001000",
    });
    const web = await store.createTextCall({
      orgId,
      propertyId,
      provider: "web",
      providerCallId: "web-no-sms-number",
      channel: "web_chat",
      fromNumber: null,
      toNumber: null,
    });
    expect([voice.smsNumberId, web.smsNumberId]).toEqual([null, null]);
  });

  it("refuses a text turn once the conversation is closed", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const store = new CallStore(db);
    const call = await store.createTextCall({
      orgId,
      propertyId,
      provider: "web",
      providerCallId: "web-closed",
      channel: "web_chat",
      fromNumber: null,
      toNumber: null,
    });
    await store.appendTurn(call.id, { role: "caller", content: "hello" });
    expect((await closeTextConversation(db, call.id))?.status).toBe("completed");
    await expect(
      store.appendTurn(call.id, { role: "agent", content: "late reply" }),
    ).rejects.toThrow("Cannot append to a finalized conversation");
    expect((await store.listTurns(call.id)).map((t) => t.content)).toEqual(["hello"]);
  });
  it("reports each recognition decision as its caller.lookup result", async () => {
    const exporter = new InMemoryLogRecordExporter();
    const provider = new LoggerProvider({
      processors: [new SimpleLogRecordProcessor({ exporter })],
    });
    expect(logs.setGlobalLoggerProvider(provider)).toBe(true);
    configureUsage({ salt: null, enabled: true, logger: null });
    try {
      const { orgId, propertyId } = await seedOrg(db);
      const store = new CallStore(db);
      const [unit] = await db.insert(units).values({ propertyId, label: "4B" }).returning();
      const [resident] = await db
        .insert(residents)
        .values({ orgId, unitId: unit?.id, name: "Sam", phone: "+15551234567" })
        .returning();
      if (!unit || !resident) throw new Error("seed failed");
      const decisions: Array<[CallerRecognition, string]> = [
        [
          { tier: "recognized", residentId: resident.id, unitId: unit.id, firstName: "Sam" },
          "matched",
        ],
        [{ tier: "anonymous", reason: "error" }, "error"],
        [{ tier: "anonymous", reason: "timeout" }, "error"],
        [{ tier: "anonymous", reason: "other_property" }, "mismatch"],
        [{ tier: "anonymous", reason: "shared" }, "mismatch"],
        [{ tier: "anonymous", reason: "work_phone" }, "mismatch"],
        [{ tier: "anonymous", reason: "no_match" }, "not_found"],
        [{ tier: "anonymous", reason: "stale" }, "not_found"],
        [{ tier: "anonymous", reason: "not_recognized" }, "not_found"],
      ];
      for (const [index, [recognition]] of decisions.entries()) {
        await store.createTextCall({
          orgId,
          propertyId,
          provider: "telnyx",
          providerCallId: `sms-lookup-${index}`,
          channel: "sms",
          fromNumber: "+15551234567",
          toNumber: "+15550001000",
          recognition,
        });
      }
      await provider.forceFlush();
      const results = exporter
        .getFinishedLogRecords()
        .filter((record) => record.eventName === "tangerine.caller.lookup")
        .map((record) => record.attributes.result);
      for (const [index, [recognition, result]] of decisions.entries()) {
        expect(
          results[index],
          recognition.tier === "anonymous" ? recognition.reason : "recognized",
        ).toBe(result);
      }
    } finally {
      resetUsage();
      logs.disable();
      await provider.shutdown();
    }
  });

  it("grants the generation lease to one holder until it is released or expires", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const store = new CallStore(db);
    const call = await store.createTextCall({
      orgId,
      propertyId,
      provider: "web",
      providerCallId: "web-generation-lease",
      channel: "web_chat",
      fromNumber: null,
      toNumber: null,
    });
    expect(await store.claimGenerationLease(call.id, "first", 60_000)).toBe(true);
    expect(await store.claimGenerationLease(call.id, "second", 60_000)).toBe(false);
    await store.releaseGenerationLease(call.id, "second");
    expect(await store.claimGenerationLease(call.id, "second", 60_000)).toBe(false);
    await store.releaseGenerationLease(call.id, "first");
    expect(await store.claimGenerationLease(call.id, "second", 60_000)).toBe(true);
    await db
      .update(calls)
      .set({ generationLeaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(calls.id, call.id));
    expect(await store.claimGenerationLease(call.id, "third", 60_000)).toBe(true);
  });

  it("lists the same open work orders for a unit as the call's context holds", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const store = new CallStore(db);
    const [unit] = await db.insert(units).values({ propertyId, label: "4B" }).returning();
    const [other] = await db.insert(units).values({ propertyId, label: "2A" }).returning();
    await db
      .insert(residents)
      .values({ orgId, unitId: unit?.id, name: "Sam", phone: "+15551234567" });
    if (!unit || !other) throw new Error("seed failed");
    await db.insert(workOrders).values([
      { orgId, propertyId, unitId: unit.id, title: "Unit leak", description: "x" },
      { orgId, propertyId, unitId: null, title: "Lobby light", description: "x" },
      { orgId, propertyId, unitId: other.id, title: "Other unit", description: "x" },
      { orgId, propertyId, unitId: unit.id, title: "Done", description: "x", status: "resolved" },
    ]);
    const call = await store.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA-open-orders",
      fromNumber: "+15551234567",
      toNumber: "+15550001000",
    });
    expect(call.unitId).toBe(unit.id);
    const ctx = await store.loadContext(call.id);
    const listed = await store.listOpenWorkOrders(propertyId, unit.id);
    expect(listed.map((order) => order.title).sort()).toEqual(["Lobby light", "Unit leak"]);
    expect(listed.map((order) => order.id)).toEqual(ctx?.openWorkOrders.map((order) => order.id));
  });
});
