import { eq, sql } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { reapStaleCalls } from "../../src/calls/reaper.js";
import { CallStore, type RetellTurn } from "../../src/calls/store.js";
import {
  calls,
  documents,
  properties,
  webhookDeliveries,
  webhookEndpoints,
} from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { CallCompletedData, CallSchema } from "../../src/http/schemas.js";
import { resolveLineSnapshot } from "../../src/lines/config.js";
import { createMetrics } from "../../src/metrics.js";
import { bindingLine } from "../../src/retell/bindings.js";
import type { RetellApi } from "../../src/retell/client.js";
import { RetellCalls } from "../../src/retell/service.js";
import { callToJson } from "../../src/storage/serialize.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const store = new CallStore(db);
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const turns: RetellTurn[] = [
  { role: "caller", content: "My sink is leaking." },
  { role: "agent", content: "I can help." },
];
const endedAt = new Date("2026-11-03T17:01:00.000Z");
const final = { status: "completed" as const, endedAt, durationSeconds: 60, turns };

async function seedCall() {
  const { orgId, propertyId } = await seedOrg(db);
  const input = {
    orgId,
    propertyId,
    providerCallId: "call_retell_1",
    fromNumber: "+15551234567",
    toNumber: "+15550001000",
    startedAt: new Date("2026-11-03T17:00:00.000Z"),
  };
  await db.insert(webhookEndpoints).values({
    orgId,
    url: "https://example.test/hook",
    secret: "test",
    events: ["call.completed"],
  });
  return { input, call: await store.createRetellInbound(input) };
}

describe("Retell call persistence", () => {
  it("keeps stated preferences private and removes them when the call ends", async () => {
    const { call } = await seedCall();
    await db
      .update(calls)
      .set({ statedLeasingPreferences: { bedrooms: 2 } })
      .where(eq(calls.id, call.id));
    const active = await store.findById(call.id);
    if (!active) throw new Error("missing call");
    expect(callToJson(active)).not.toHaveProperty("statedLeasingPreferences");
    await store.finalizeRetellCall(call.id, final);
    expect((await store.findById(call.id))?.statedLeasingPreferences).toBeNull();
    expect(JSON.stringify(await db.select().from(webhookDeliveries))).not.toContain(
      "statedLeasingPreferences",
    );
  });
  it("meters the provider's assistant duration and records the transfer time", async () => {
    const { call } = await seedCall();
    await db
      .update(calls)
      .set({
        handoffReason: "routing_transfer",
        handoffData: { departmentId: "leasing", outcome: "returned" },
      })
      .where(eq(calls.id, call.id));
    const current = await store.findById(call.id);
    if (!current) throw new Error("Missing call");
    const service = new RetellCalls(
      { db, callStore: store, log: pino({ level: "silent" }), metrics: createMetrics() } as Deps,
      {} as RetellApi,
    );
    const resolved = {
      call: current,
      remote: {
        call_status: "ended",
        end_timestamp: endedAt.getTime(),
        duration_ms: 10_000,
        disconnection_reason: "call_transfer",
        transcript_object: [],
      },
    } as unknown as Parameters<RetellCalls["finalize"]>[0];
    expect(await service.finalize(resolved)).toBe(true);
    expect(await store.findById(call.id)).toMatchObject({
      durationSeconds: 10,
      handoffReason: "routing_transfer",
      handoffData: {
        departmentId: "leasing",
        outcome: "transferred",
        transferredAt: endedAt.toISOString(),
      },
    });
  });
  it("snapshots a configured revision and preserves it across retries", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const legacy = resolveLineSnapshot(undefined, propertyId);
    const snapshot = {
      kind: "configured" as const,
      revision: { ...legacy.revision, lineId: "configured-line", revision: 3 },
    };
    const input = {
      orgId,
      propertyId,
      providerCallId: "call_snapshot",
      fromNumber: "+15551234567",
      toNumber: "+15550001000",
      startedAt: new Date(),
      lineSnapshot: snapshot,
    };
    const first = await store.createRetellInbound(input);
    expect(JSON.parse(first.sessionConfigSnapshot ?? "null")).toEqual(snapshot);
    expect(first.recognition).toEqual({ tier: "anonymous", reason: "disabled" });
    const retry = await store.createRetellInbound({ ...input, lineSnapshot: legacy });
    expect(retry.sessionConfigSnapshot).toEqual(first.sessionConfigSnapshot);
    expect(retry.recognition).toEqual({ tier: "anonymous", reason: "disabled" });
    await expect(
      store.createRetellInbound({
        ...input,
        providerCallId: "call_wrong_property",
        lineSnapshot: { ...snapshot, revision: { ...snapshot.revision, propertyId: "other" } },
      }),
    ).rejects.toThrow();
  });

  it("loads configured bindings and preserves their snapshot across retries", async () => {
    const { propertyId } = await seedOrg(db);
    const base = { agentId: "agent_test", phoneNumber: "+15550001000", propertyId };
    const legacy = resolveLineSnapshot(undefined, propertyId);
    const revision = { ...legacy.revision, lineId: "configured-line", revision: 2 };
    const remote = {
      call_id: "call_blocked",
      call_type: "phone_call" as const,
      direction: "inbound" as const,
      agent_id: base.agentId,
      from_number: "+15551234567",
      to_number: base.phoneNumber,
      call_status: "ongoing" as const,
    };
    expect((await bindingLine(db, base)).state).toBe("maintenance");
    expect((await bindingLine(db, { ...base, line: revision })).state).toBe("loaded");
    expect((await bindingLine(db, { ...base, line: null })).state).toBe("invalid");
    expect(
      (await bindingLine(db, { ...base, line: { ...revision, propertyId: "other" } })).state,
    ).toBe("invalid");
    const configured = new RetellCalls(
      { db, callStore: store, config: { RETELL_BINDINGS: [{ ...base, line: revision }] } } as Deps,
      { getCall: async () => remote } as RetellApi,
    );
    const result = await configured.resolve(remote.call_id);
    expect(JSON.parse(result.call.sessionConfigSnapshot ?? "null")).toEqual({
      kind: "configured",
      revision,
    });
    expect(result.call.recognition).toEqual({ tier: "anonymous", reason: "disabled" });
    const updated = new RetellCalls(
      {
        db,
        callStore: store,
        config: { RETELL_BINDINGS: [{ ...base, line: { ...revision, revision: 3 } }] },
      } as Deps,
      { getCall: async () => remote } as RetellApi,
    );
    expect((await updated.resolve(remote.call_id)).call.sessionConfigSnapshot).toBe(
      result.call.sessionConfigSnapshot,
    );
    const invalidRetry = new RetellCalls(
      { db, callStore: store, config: { RETELL_BINDINGS: [{ ...base, line: null }] } } as Deps,
      { getCall: async () => remote } as RetellApi,
    );
    expect((await invalidRetry.resolve(remote.call_id)).call.sessionConfigSnapshot).toBe(
      result.call.sessionConfigSnapshot,
    );
    const select = db.select.bind(db);
    const broken = vi.spyOn(db, "select").mockImplementation((...args) => {
      if (args[0]?.id === documents.id) throw new Error("collection lookup down");
      return select(...args);
    });
    try {
      expect((await configured.resolve(remote.call_id)).call.sessionConfigSnapshot).toBe(
        result.call.sessionConfigSnapshot,
      );
    } finally {
      broken.mockRestore();
    }
  });

  it("validates selected public collections against the binding property", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const [other] = await db
      .insert(properties)
      .values({ orgId, name: "Other", address: "Other", phoneNumber: "+15550001001" })
      .returning();
    if (!other) throw new Error("Missing property");
    const [publicDoc, privateDoc, foreignDoc] = await db
      .insert(documents)
      .values([
        { orgId, propertyId, title: "Public", content: "Public", isPublic: true },
        { orgId, propertyId, title: "Private", content: "Private" },
        { orgId, propertyId: other.id, title: "Other", content: "Other", isPublic: true },
      ])
      .returning();
    if (!publicDoc || !privateDoc || !foreignDoc) throw new Error("Missing documents");
    const revision = resolveLineSnapshot(undefined, propertyId).revision;
    const binding = { agentId: "agent_test", phoneNumber: "+15550001000", propertyId };
    const withCollection = (id: string) => ({
      ...revision,
      workflows: revision.workflows.map((workflow) =>
        workflow.kind === "builtin" && workflow.builtinId === "document_answers"
          ? { ...workflow, collectionIds: [id] }
          : workflow,
      ),
    });
    expect((await bindingLine(db, { ...binding, line: withCollection(publicDoc.id) })).state).toBe(
      "loaded",
    );
    for (const id of [privateDoc.id, foreignDoc.id]) {
      const result = await bindingLine(db, { ...binding, line: withCollection(id) });
      expect(result).toMatchObject({ state: "loaded", unavailableCollectionIds: [id] });
      expect(
        result.snapshot?.revision.workflows.find((workflow) => workflow.id === "document_answers")
          ?.collectionIds,
      ).toEqual([]);
    }
    await db.update(documents).set({ isPublic: false }).where(eq(documents.id, publicDoc.id));
    expect(await bindingLine(db, { ...binding, line: withCollection(publicDoc.id) })).toMatchObject(
      {
        state: "loaded",
        unavailableCollectionIds: [publicDoc.id],
      },
    );
  });

  it("keeps an existing legacy call resumable and finalizable when its binding changes", async () => {
    const { input, call } = await seedCall();
    const remote = {
      call_id: input.providerCallId,
      call_type: "phone_call" as const,
      direction: "inbound" as const,
      agent_id: "agent_test",
      from_number: input.fromNumber,
      to_number: input.toNumber,
      call_status: "ongoing" as const,
    };
    const binding = {
      agentId: remote.agent_id,
      phoneNumber: input.toNumber,
      propertyId: input.propertyId,
      line: null,
    };
    const api = { getCall: async () => remote } as RetellApi;
    const service = new RetellCalls(
      { db, callStore: store, config: { RETELL_BINDINGS: [binding] } } as Deps,
      api,
    );
    expect((await service.resolve(input.providerCallId)).call.id).toBe(call.id);
    const ended = {
      ...remote,
      call_status: "ended" as const,
      end_timestamp: endedAt.getTime(),
      transcript_object: [],
    };
    const finalService = new RetellCalls(
      {
        db,
        callStore: store,
        config: { RETELL_BINDINGS: [binding] },
        log: pino({ level: "silent" }),
        metrics: createMetrics(),
      } as Deps,
      { getCall: async () => ended } as RetellApi,
    );
    const resolved = await finalService.resolve(input.providerCallId);
    expect(await finalService.finalize(resolved)).toBe(true);
    expect((await store.findById(call.id))?.status).toBe("completed");
  });

  it("refuses an existing call whose snapshot becomes configured during resolution", async () => {
    const { input } = await seedCall();
    const binding = {
      agentId: "agent_test",
      phoneNumber: input.toNumber,
      propertyId: input.propertyId,
    };
    const remote = {
      call_id: input.providerCallId,
      call_type: "phone_call" as const,
      direction: "inbound" as const,
      agent_id: binding.agentId,
      from_number: input.fromNumber,
      to_number: input.toNumber,
      call_status: "ongoing" as const,
    };
    const find = store.findByProviderId.bind(store);
    const spy = vi.spyOn(store, "findByProviderId").mockImplementationOnce(async (...args) => {
      const existing = await find(...args);
      const revision = resolveLineSnapshot(undefined, input.propertyId).revision;
      await db
        .update(calls)
        .set({ sessionConfigSnapshot: JSON.stringify({ kind: "configured", revision }) })
        .where(eq(calls.providerCallId, input.providerCallId));
      return existing;
    });
    try {
      const service = new RetellCalls(
        { db, callStore: store, config: { RETELL_BINDINGS: [binding] } } as Deps,
        { getCall: async () => remote } as RetellApi,
      );
      await expect(service.resolve(input.providerCallId)).rejects.toThrow(
        "Session configuration changed",
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("logs the committed triage reset when the Retell finalizer closes a call", async () => {
    const { call } = await seedCall();
    await db.update(calls).set({ triageStatus: "failed" }).where(eq(calls.id, call.id));
    const entries: Array<Record<string, unknown>> = [];
    const log = pino({}, { write: (line) => entries.push(JSON.parse(line)) });
    const service = new RetellCalls(
      { db, callStore: store, log, metrics: createMetrics() } as Deps,
      {} as RetellApi,
    );
    const resolved = {
      call,
      remote: { call_status: "ended", end_timestamp: endedAt.getTime(), transcript_object: [] },
    } as unknown as Parameters<RetellCalls["finalize"]>[0];
    expect(await service.finalize(resolved)).toBe(true);
    expect(await service.finalize(resolved)).toBe(true);
    expect(entries.filter((entry) => entry.machine === "triage")).toEqual([
      expect.objectContaining({
        id: call.id,
        from: "failed",
        event: "close",
        to: "pending",
        actor: "retell-finalizer",
      }),
    ]);
  });

  it.each(["pending", "running", "completed", "failed", "skipped"] as const)(
    "finalizes an in-progress call with triage %s by resetting only status and retry time",
    async (triageStatus) => {
      const { call } = await seedCall();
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
      const closed = await store.finalizeRetellCall(call.id, final);
      expect(closed).toMatchObject({
        triageStatus: "pending",
        triageAttempts: 7,
        triageError: "old error",
        summary: "old summary",
      });
      expect(closed?.triageNextAttemptAt?.getTime()).toBeGreaterThanOrEqual(before);
      expect(await store.finalizeRetellCall(call.id, final)).toBeNull();
      expect(await db.select().from(webhookDeliveries)).toHaveLength(1);
    },
  );

  it("creates concurrently and idempotently without a Twilio SID", async () => {
    const { input, call } = await seedCall();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => new CallStore(db).createRetellInbound(input)),
    );
    expect(results.every((row) => row.id === call.id && !row.inserted)).toBe(true);
    expect(call).toMatchObject({
      inserted: true,
      provider: "retell",
      providerCallId: input.providerCallId,
      twilioCallSid: null,
      startedAt: input.startedAt,
    });
    expect(await store.findByProviderId("retell", input.providerCallId)).toMatchObject({
      id: call.id,
    });
    expect(await store.findByProviderId("twilio", input.providerCallId)).toBeNull();
    expect(CallSchema.parse(callToJson(call))).toMatchObject({ twilioCallSid: null });
    const raced = await Promise.all(
      Array.from({ length: 5 }, () =>
        new CallStore(db).createRetellInbound({ ...input, providerCallId: "call_race" }),
      ),
    );
    expect(raced.filter((row) => row.inserted)).toHaveLength(1);
    expect(new Set(raced.map((row) => row.id)).size).toBe(1);
  });

  it("rejects existing IDs bound to another tenant, property, caller, or called number", async () => {
    const { input } = await seedCall();
    const other = await seedOrg(db, { phoneNumber: "+15550002000" });
    for (const changed of [
      { orgId: other.orgId, propertyId: other.propertyId },
      { propertyId: other.propertyId },
      { fromNumber: "+15551234568" },
      { toNumber: "+15550002000" },
    ]) {
      await expect(store.createRetellInbound({ ...input, ...changed })).rejects.toThrow();
    }
    expect(await db.select().from(calls)).toHaveLength(1);
    await expect(
      store.createRetellInbound({ ...input, orgId: other.orgId, providerCallId: "new" }),
    ).rejects.toThrow("property does not belong");
  });

  it("authoritatively replaces speech while retaining tool identity, metadata and order", async () => {
    const { call } = await seedCall();
    await store.syncRetellTranscript(call.id, turns);
    const tool = await store.appendTurn(call.id, {
      role: "tool",
      content: "Created work order",
      toolName: "create_work_order",
      toolInput: { title: "Sink" },
      toolOutput: { id: "wo_1" },
    });
    await store.appendTurn(call.id, { role: "agent", content: "This was not spoken" });
    const replacement: RetellTurn[] = [
      { role: "caller", content: "The sink is leaking badly." },
      { role: "agent", content: "I can" },
      { role: "caller", content: "Please hurry." },
    ];
    await store.syncRetellTranscript(call.id, replacement);
    await store.syncRetellTranscript(call.id, replacement);
    const saved = await store.listTurns(call.id);
    expect(saved.map((turn) => [turn.seq, turn.role, turn.content])).toEqual([
      [0, "caller", replacement[0]?.content],
      [1, "agent", replacement[1]?.content],
      [2, "tool", tool.content],
      [3, "caller", replacement[2]?.content],
    ]);
    expect(saved[2]).toEqual(tool);
    await store.syncRetellTranscript(call.id, []);
    expect(await store.listTurns(call.id)).toEqual([{ ...tool, seq: 0 }]);
  });

  it("serializes tool appends against snapshots without losing tool rows", async () => {
    const { call } = await seedCall();
    await Promise.all([
      store.syncRetellTranscript(call.id, turns),
      ...Array.from({ length: 6 }, (_, i) =>
        store.appendTurn(call.id, { role: "tool", content: `tool ${i}` }),
      ),
      store.syncRetellTranscript(call.id, turns),
    ]);
    const saved = await store.listTurns(call.id);
    expect(saved.filter((turn) => turn.role === "tool")).toHaveLength(6);
    expect(
      saved.filter((turn) => turn.role !== "tool").map(({ role, content }) => ({ role, content })),
    ).toEqual(turns);
    expect(saved.map((turn) => turn.seq)).toEqual(Array.from({ length: 8 }, (_, i) => i));
  });

  it("finalizes once across concurrent events, freezes transcript and never re-triages retries", async () => {
    const { call } = await seedCall();
    await store.syncRetellTranscript(call.id, [{ role: "caller", content: "partial" }]);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => new CallStore(db).finalizeRetellCall(call.id, final)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await store.findById(call.id)).toMatchObject({
      status: "completed",
      endedAt,
      durationSeconds: 60,
      triageStatus: "pending",
    });
    const deliveries = await db.select().from(webhookDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(CallCompletedData.parse(deliveries[0]?.payload).call).toMatchObject({
      provider: "retell",
      providerCallId: call.providerCallId,
      twilioCallSid: null,
    });
    const saved = await store.listTurns(call.id);
    expect(saved.map(({ role, content }) => ({ role, content }))).toEqual(turns);
    const claimed = await db.transaction((tx) => store.claimForTriage(tx));
    if (!claimed) throw new Error("call not claimed");
    expect(await store.finishTriage(claimed, { status: "completed", summary: "Done" })).toBe(true);
    expect(
      await store.finalizeRetellCall(call.id, { ...final, status: "failed", turns: [] }),
    ).toBeNull();
    expect(await store.syncRetellTranscript(call.id, [])).toBe(false);
    await expect(store.appendTurn(call.id, { role: "tool", content: "late" })).rejects.toThrow(
      "finalized",
    );
    await store.truncateTurn(saved[1]?.id ?? "", "late interrupt");
    expect(await store.listTurns(call.id)).toEqual(saved);
    expect(await db.transaction((tx) => store.claimForTriage(tx))).toBeNull();
    expect(await db.select().from(webhookDeliveries)).toHaveLength(1);
  });

  it("rolls transcript and closure back when outbox insertion fails", async () => {
    const { call } = await seedCall();
    await store.syncRetellTranscript(call.id, [{ role: "caller", content: "partial" }]);
    const before = await store.listTurns(call.id);
    // SQLite cannot add a constraint to an existing table, so the outbox failure is a trigger
    // that aborts the insert; the transaction must roll back the transcript with it.
    await db.run(sql`create trigger retell_test_outbox_failure before insert on webhook_deliveries
      when new.event_type = 'call.completed'
      begin select raise(abort, 'outbox failure'); end`);
    try {
      await expect(store.finalizeRetellCall(call.id, final)).rejects.toThrow();
    } finally {
      await db.run(sql`drop trigger retell_test_outbox_failure`);
    }
    expect(await store.findById(call.id)).toMatchObject({ status: "in_progress", endedAt: null });
    expect(await store.listTurns(call.id)).toEqual(before);
    expect(await db.select().from(webhookDeliveries)).toHaveLength(0);
    expect(await store.finalizeRetellCall(call.id, final)).toMatchObject({ status: "completed" });
  });

  it("keeps the final snapshot when live snapshots race the close", async () => {
    const { call } = await seedCall();
    await Promise.all([
      store.syncRetellTranscript(call.id, [{ role: "caller", content: "partial before" }]),
      store.finalizeRetellCall(call.id, final),
      store.syncRetellTranscript(call.id, [{ role: "caller", content: "partial after" }]),
    ]);
    expect(
      (await store.listTurns(call.id)).map(({ role, content }) => ({ role, content })),
    ).toEqual(turns);
    expect(await db.select().from(webhookDeliveries)).toHaveLength(1);
  });

  it("handles failed calls and rejects Twilio calls on Retell mutation paths", async () => {
    const { input, call } = await seedCall();
    expect(
      await store.finalizeRetellCall(call.id, {
        ...final,
        status: "failed",
        durationSeconds: null,
        turns: [],
      }),
    ).toMatchObject({ status: "failed", durationSeconds: null });
    const twilio = await store.createInbound({ ...input, twilioCallSid: "CA1" });
    await expect(store.syncRetellTranscript(twilio.id, turns)).rejects.toThrow(
      "Retell call not found",
    );
    await expect(store.finalizeRetellCall(twilio.id, final)).rejects.toThrow(
      "Retell call not found",
    );
    expect((await store.findById(twilio.id))?.status).toBe("in_progress");
  });

  it("leaves stale Retell calls for authenticated provider reconciliation, not the Twilio reaper", async () => {
    const { call } = await seedCall();
    await db
      .update(calls)
      .set({ startedAt: new Date(Date.now() - 7 * 3_600_000) })
      .where(eq(calls.id, call.id));
    expect(await store.findStaleInProgress(6 * 3_600_000)).toEqual([]);
    expect(
      await reapStaleCalls({
        callStore: store,
        log: pino({ level: "silent" }),
        metrics: createMetrics(),
      }),
    ).toBe(0);
    expect((await store.findById(call.id))?.status).toBe("in_progress");
    expect(await db.transaction((tx) => store.claimForTriage(tx))).toBeNull();
  });
});
