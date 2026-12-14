import { eq, sql } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { runCustomMessage } from "../../src/agent/custom-message.js";
import {
  beginCustomMessageIntent,
  type CustomMessageScope,
  createCustomMessageAdapter,
  restoreCustomMessageIntent,
  staleCustomMessageIntentForTransition,
} from "../../src/agent/custom-message-store.js";
import { buildTools } from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import {
  calls,
  callTurns,
  callWorkflowLookupFailures,
  events,
  officeMessages,
  properties,
  residents,
  units,
} from "../../src/db/schema.js";
import { LINE_TEMPLATES, resolveLineSnapshot } from "../../src/lines/config.js";
import { transitionWorkflow } from "../../src/lines/workflow-state.js";
import { legacyInquiryWorkflows } from "../fixtures/legacy-inquiry.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

async function setup() {
  const { orgId, propertyId } = await seedOrg(db, { phoneNumber: null });
  const store = new CallStore(db);
  const call = await store.createTextCall({
    orgId,
    propertyId,
    provider: "web",
    providerCallId: "custom-test",
    channel: "web_chat",
    fromNumber: null,
    toNumber: null,
    recognition: { tier: "anonymous", reason: "disabled" },
  });
  const [property] = await db.select().from(properties).where(eq(properties.id, propertyId));
  const template = LINE_TEMPLATES.find((item) => item.id === "prospective_tenants");
  if (!property || !template || !call.identityEpoch) throw new Error("missing fixture");
  const snapshot = resolveLineSnapshot(
    {
      schemaVersion: 1,
      lineId: "line",
      propertyId,
      revision: 1,
      name: "Line",
      workflows: legacyInquiryWorkflows(template.workflows),
    },
    propertyId,
  );
  await db
    .update(calls)
    .set({ sessionConfigSnapshot: JSON.stringify(snapshot) })
    .where(eq(calls.id, call.id));
  const ctx: CallContext = {
    callId: call.id,
    orgId,
    property,
    resident: null,
    unit: null,
    openWorkOrders: [],
    recognition: { tier: "anonymous", reason: "disabled" },
    channel: "web_chat",
    profile: profileFor("web_chat"),
    callerVerified: false,
    priorTurns: [],
    fromNumber: null,
    startedAt: call.startedAt,
    identityEpoch: call.identityEpoch,
  };
  const scope: CustomMessageScope = {
    ctx,
    workflowId: "inquiry",
    workflowEpoch: "epoch-1",
    attestWorkflow: async (_tx, _workflow, epoch) => epoch === "epoch-1",
  };
  await db.insert(callTurns).values({
    callId: call.id,
    seq: 0,
    role: "caller",
    content: "I want to leave a message.\nSeeking a home. Sam 5550101234 2026-12-01 2",
  });
  return { scope, call, snapshot };
}

const input = {
  body: "Seeking a home",
  callerStatedName: "Sam",
  callerStatedCallback: null,
  details: [
    { index: 0, value: "Sam" },
    { index: 1, value: "5550101234" },
    { index: 2, value: "2026-12-01" },
    { index: 3, value: 2 },
  ],
};
const secondInput = { ...input, body: "Also need parking" };

describe("transactional custom message intents", () => {
  it("does not infer a message intent from an agent turn", async () => {
    const { scope, call } = await setup();
    await db.delete(callTurns).where(eq(callTurns.callId, call.id));
    await db
      .insert(callTurns)
      .values([{ callId: call.id, seq: 0, role: "agent", content: "I want to leave a message" }]);
    await expect(beginCustomMessageIntent(db, scope, null)).rejects.toThrow(
      "message intent evidence unavailable",
    );
    expect(await db.select().from(officeMessages)).toHaveLength(0);
  });

  it("rotates once after consent across transcript resynchronization", async () => {
    const { scope, call } = await setup();
    const store = new CallStore(db);
    await db
      .update(calls)
      .set({
        provider: "retell",
        channel: "voice",
        fromNumber: "+15550101234",
        toNumber: "+15550101235",
        historyBoundary: '{"version":1,"kind":"fresh"}',
      })
      .where(eq(calls.id, call.id));
    const selection = [
      { role: "agent" as const, content: "May I save a message?" },
      { role: "caller" as const, content: "Yes" },
    ];
    const initial = [
      ...selection,
      { role: "caller" as const, content: "Seeking a home. Sam 5550101234 2026-12-01 2" },
    ];
    expect(await store.syncRetellTranscript(call.id, selection)).toBe(true);
    scope.ctx.workflowSelectionEnabled = true;
    scope.ctx.channel = "voice";
    scope.ctx.retellTranscript = selection.map((turn) => ({
      role: turn.role === "caller" ? "user" : "agent",
      content: turn.content,
    }));
    scope.ctx.identityEpoch = (await store.findById(call.id))?.identityEpoch ?? "";
    const tools = buildTools({
      db,
      callStore: store,
      ctx: scope.ctx,
      log: pino({ level: "silent" }),
    });
    expect((await tools.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
    expect((await tools.run("save_custom_message", input)).isError).toBe(true);
    expect(await store.syncRetellTranscript(call.id, initial)).toBe(true);
    expect((await tools.run("save_custom_message", input)).isError).toBe(false);
    expect(await store.syncRetellTranscript(call.id, initial)).toBe(true);
    expect((await tools.run("save_custom_message", input)).isError).toBe(false);
    expect(await db.select().from(officeMessages)).toHaveLength(1);
    const ending = await tools.run("end_call", {
      reason: "callback",
      farewell: "Goodbye",
      summary: "Follow up about the inquiry",
      callback_for: "question",
    });
    expect(ending.output).toContain("a message for the office");
    expect(ending.output).not.toMatch(/not saved|could not be confirmed/i);
    const later = [
      ...initial,
      { role: "agent" as const, content: "May I save another message?" },
      { role: "caller" as const, content: "Yes" },
      { role: "caller" as const, content: "Also need parking" },
    ];
    expect(await store.syncRetellTranscript(call.id, later)).toBe(true);
    const attempts = await Promise.all([
      tools.run("save_custom_message", input),
      tools.run("save_custom_message", secondInput),
      tools.run("save_custom_message", secondInput),
    ]);
    expect(attempts[0]?.isError).toBe(true);
    expect(attempts.slice(1).every((result) => !result.isError)).toBe(true);
    expect(await db.select().from(officeMessages)).toHaveLength(2);
    expect(await store.syncRetellTranscript(call.id, later)).toBe(true);
    expect((await tools.run("save_custom_message", secondInput)).isError).toBe(false);
    expect(await db.select().from(officeMessages)).toHaveLength(2);
    const tampered = [
      { role: "caller" as const, content: "Changed history" },
      ...later.slice(1),
      { role: "caller" as const, content: "I want to leave another message.\nA different message" },
    ];
    expect(await store.syncRetellTranscript(call.id, tampered)).toBe(true);
    expect(
      (await tools.run("save_custom_message", { ...input, body: "A different message" })).isError,
    ).toBe(true);
    expect(await db.select().from(officeMessages)).toHaveLength(2);
  });

  it("saves summaries and normalized details after a caller turn in the workflow", async () => {
    const { scope, call } = await setup();
    scope.ctx.workflowSelectionEnabled = true;
    const store = new CallStore(db);
    const current = await store.findById(call.id);
    scope.ctx.identityEpoch = current?.identityEpoch ?? "";
    const tools = buildTools({
      db,
      callStore: store,
      ctx: scope.ctx,
      log: pino({ level: "silent" }),
    });
    expect((await tools.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
    const definitions = await tools.configuredDefinitions(scope.ctx.identityEpoch ?? "");
    expect(definitions.definitions.some((tool) => tool.name === "save_custom_message")).toBe(true);
    await db.insert(callTurns).values({
      callId: call.id,
      seq: 2,
      role: "agent",
      content: "Private resident record",
    });
    expect((await tools.run("save_custom_message", input)).isError).toBe(true);
    await db.insert(callTurns).values({
      callId: call.id,
      seq: 3,
      role: "caller",
      content:
        "I'm looking for a two bedroom home starting December first. Call me at 555 010 1234.",
    });
    expect((await tools.run("save_custom_message", input)).isError).toBe(false);
    expect((await tools.run("save_custom_message", input)).isError).toBe(false);
    expect(await db.select().from(officeMessages)).toHaveLength(1);
    await db.insert(callTurns).values({
      callId: call.id,
      seq: 4,
      role: "caller",
      content: "I want to leave another message.\nAlso need parking",
      createdAt: new Date(Date.now() + 1000),
    });
    expect((await tools.run("save_custom_message", input)).isError).toBe(true);
    expect(await db.select().from(officeMessages)).toHaveLength(1);
    expect((await tools.run("save_custom_message", secondInput)).isError).toBe(false);
    expect(await db.select().from(officeMessages)).toHaveLength(2);
  });

  it("accepts an explicit caller decline but not a model assertion", async () => {
    const { scope, call, snapshot } = await setup();
    const workflow = snapshot.revision.workflows.find((item) => item.id === "inquiry");
    if (!workflow) throw new Error("missing workflow");
    workflow.identification = "try_then_continue";
    await db
      .update(calls)
      .set({ sessionConfigSnapshot: JSON.stringify(snapshot) })
      .where(eq(calls.id, call.id));
    const current = await new CallStore(db).findById(call.id);
    scope.ctx.identityEpoch = current?.identityEpoch ?? "";
    const key = await beginCustomMessageIntent(db, scope, null);
    const adapter = createCustomMessageAdapter(db, scope, key);
    await db.insert(callTurns).values({
      callId: call.id,
      seq: 1,
      role: "agent",
      content: "I decline to provide my name and unit",
    });
    expect((await runCustomMessage(input, adapter)).isError).toBe(true);
    await db.insert(callTurns).values({
      callId: call.id,
      seq: 2,
      role: "caller",
      content: "I decline to provide my name and unit",
    });
    expect((await runCustomMessage(input, adapter)).isError).toBe(false);
  });

  it("requires completed failures instead of reserved lookup attempts", async () => {
    const { scope, call, snapshot } = await setup();
    const workflow = snapshot.revision.workflows.find((item) => item.id === "inquiry");
    if (!workflow) throw new Error("missing workflow");
    workflow.identification = "try_then_continue";
    await db
      .update(calls)
      .set({
        lookupAttempts: 2,
        sessionConfigSnapshot: JSON.stringify(snapshot),
      })
      .where(eq(calls.id, call.id));
    const key = await beginCustomMessageIntent(db, scope, null);
    const adapter = createCustomMessageAdapter(db, scope, key);
    expect((await runCustomMessage(input, adapter)).isError).toBe(true);
    await db.insert(callWorkflowLookupFailures).values({ callId: call.id, attempt: 1 });
    expect((await runCustomMessage(input, adapter)).isError).toBe(true);
    await db.insert(callWorkflowLookupFailures).values({ callId: call.id, attempt: 2 });
    expect((await runCustomMessage(input, adapter)).isError).toBe(false);
    expect(await db.select().from(officeMessages)).toHaveLength(1);
  });

  it("reuses an intent on reconnect, fences a replay, and saves a second intent", async () => {
    const { scope } = await setup();
    const first = await beginCustomMessageIntent(db, scope, null);
    await expect(beginCustomMessageIntent(db, scope, first)).rejects.toThrow();
    const adapter = createCustomMessageAdapter(db, scope, first);
    expect((await runCustomMessage(input, adapter)).isError).toBe(false);
    const restored = await restoreCustomMessageIntent(db, scope);
    expect(restored).toBe(first);
    expect(
      (await runCustomMessage(input, createCustomMessageAdapter(db, scope, restored ?? "")))
        .isError,
    ).toBe(false);
    expect(await db.select().from(officeMessages)).toHaveLength(1);
    expect(await db.select().from(events)).toHaveLength(1);
    await db.insert(callTurns).values({
      callId: scope.ctx.callId,
      seq: 1,
      role: "agent",
      content: "Would you like to add anything?",
    });
    await expect(beginCustomMessageIntent(db, scope, first)).rejects.toThrow(
      "new message evidence unavailable",
    );
    await db.insert(callTurns).values({
      callId: scope.ctx.callId,
      seq: 2,
      role: "caller",
      content: "I want to leave another message.\nAlso need parking",
      createdAt: new Date(Date.now() + 1000),
    });
    const second = await beginCustomMessageIntent(db, scope, first);
    expect(second).not.toBe(first);
    expect((await runCustomMessage(input, adapter)).isError).toBe(true);
    expect(
      (await runCustomMessage(secondInput, createCustomMessageAdapter(db, scope, second))).isError,
    ).toBe(false);
    expect(await db.select().from(officeMessages)).toHaveLength(2);
    expect(await db.select().from(events)).toHaveLength(2);
    await expect(beginCustomMessageIntent(db, scope, first)).rejects.toThrow();
  });

  it("rolls back message when event persistence fails", async () => {
    const { scope } = await setup();
    const key = await beginCustomMessageIntent(db, scope, null);
    await db.run(
      sql.raw(
        "create trigger reject_custom_event before insert on events begin select raise(abort, 'injected failure'); end",
      ),
    );
    try {
      const result = await runCustomMessage(input, createCustomMessageAdapter(db, scope, key));
      expect(result.isError).toBe(true);
      expect(result.output).toContain("could not be saved");
      expect(await db.select().from(officeMessages)).toHaveLength(0);
      expect(await db.select().from(events)).toHaveLength(0);
    } finally {
      await db.run(sql.raw("drop trigger reject_custom_event"));
    }
  });

  it("fails a corrected retry rather than claiming it was saved", async () => {
    const { scope } = await setup();
    const key = await beginCustomMessageIntent(db, scope, null);
    const adapter = createCustomMessageAdapter(db, scope, key);
    expect((await runCustomMessage(input, adapter)).isError).toBe(false);
    const result = await runCustomMessage({ ...input, body: "corrected message" }, adapter);
    expect(result.isError).toBe(true);
    expect(result.output).toContain("could not be saved");
    expect(await db.select().from(events)).toHaveLength(1);
  });

  it.each(["workflow", "identity"] as const)(
    "supersedes an unsaved intent after an attested %s epoch transition",
    async (changed) => {
      const { scope, call } = await setup();
      let activeEpoch = "epoch-1";
      scope.attestWorkflow = async (_tx, _id, epoch) => epoch === activeEpoch;
      const first = await beginCustomMessageIntent(db, scope, null);
      const oldAdapter = createCustomMessageAdapter(db, scope, first);
      const nextScope: CustomMessageScope = { ...scope, ctx: { ...scope.ctx } };
      if (changed === "workflow") {
        activeEpoch = "epoch-2";
        nextScope.workflowEpoch = activeEpoch;
      } else {
        await db.update(calls).set({ identityEpoch: "identity-2" }).where(eq(calls.id, call.id));
        nextScope.ctx.identityEpoch = "identity-2";
      }
      await expect(restoreCustomMessageIntent(db, nextScope)).rejects.toThrow("stale");
      const stale = await staleCustomMessageIntentForTransition(db, nextScope);
      expect(stale).toBe(first);
      const next = await beginCustomMessageIntent(db, nextScope, stale);
      expect((await runCustomMessage(input, oldAdapter)).isError).toBe(true);
      expect(
        (await runCustomMessage(input, createCustomMessageAdapter(db, nextScope, next))).isError,
      ).toBe(false);
      expect(await db.select().from(officeMessages)).toHaveLength(1);
      await expect(beginCustomMessageIntent(db, nextScope, first)).rejects.toThrow(
        "intent changed",
      );
    },
  );

  it("rejects stale workflow, identity and snapshot without writes", async () => {
    const { scope, call, snapshot } = await setup();
    const key = await beginCustomMessageIntent(db, scope, null);
    const adapter = createCustomMessageAdapter(db, scope, key);
    scope.workflowEpoch = "stale";
    expect((await runCustomMessage(input, adapter)).isError).toBe(true);
    scope.workflowEpoch = "epoch-1";
    await db.update(calls).set({ identityEpoch: "new-epoch" }).where(eq(calls.id, call.id));
    expect((await runCustomMessage(input, adapter)).isError).toBe(true);
    await db
      .update(calls)
      .set({
        identityEpoch: scope.ctx.identityEpoch,
        sessionConfigSnapshot: JSON.stringify({
          ...snapshot,
          revision: { ...snapshot.revision, name: "changed" },
        }),
      })
      .where(eq(calls.id, call.id));
    expect((await runCustomMessage(input, adapter)).isError).toBe(true);
    expect(await db.select().from(officeMessages)).toHaveLength(0);
  });

  it("links only current lookup evidence and rejects invalidated identity", async () => {
    const { scope, call, snapshot } = await setup();
    const [unit] = await db
      .insert(units)
      .values({ propertyId: scope.ctx.property.id, label: "A" })
      .returning();
    if (!unit) throw new Error("missing unit");
    const [resident] = await db
      .insert(residents)
      .values({ orgId: scope.ctx.orgId, unitId: unit.id, name: "Sam Example" })
      .returning();
    if (!resident) throw new Error("missing resident");
    const workflow = snapshot.revision.workflows.find((w) => w.id === "inquiry");
    if (!workflow) throw new Error("missing workflow");
    workflow.identification = "required";
    await db
      .update(calls)
      .set({ sessionConfigSnapshot: JSON.stringify(snapshot) })
      .where(eq(calls.id, call.id));
    const selected = await transitionWorkflow(db, {
      callId: call.id,
      orgId: scope.ctx.orgId,
      propertyId: scope.ctx.property.id,
      expectedEpoch: scope.ctx.identityEpoch ?? "",
      workflowId: workflow.id,
      allowedCollectionIds: new Set(),
    });
    scope.ctx.identityEpoch = selected.epoch;
    scope.ctx.workflowSelectionEnabled = true;
    const tools = buildTools({
      db,
      callStore: new CallStore(db),
      ctx: scope.ctx,
      log: pino({ level: "silent" }),
    });
    await new CallStore(db).appendTurn(
      call.id,
      { role: "caller", content: "Sam Example, unit A" },
      undefined,
      selected.epoch,
    );
    expect(
      (await tools.run("lookup_resident", { name: "Sam Example", unit_label: "A" })).isError,
    ).toBe(false);
    expect(scope.ctx.callerVerified).toBe(true);
    await new CallStore(db).appendTurn(
      call.id,
      { role: "caller", content: "Please send my note." },
      undefined,
      scope.ctx.identityEpoch,
    );
    const key = await beginCustomMessageIntent(db, scope, null);
    const adapter = createCustomMessageAdapter(db, scope, key);
    expect((await runCustomMessage(input, adapter)).isError).toBe(false);
    const [message] = await db.select().from(officeMessages);
    expect(message).toMatchObject({
      identityStatus: "verified",
      residentId: resident.id,
      unitId: unit.id,
    });
    await db.update(calls).set({ lookupEvidence: null }).where(eq(calls.id, call.id));
    expect((await runCustomMessage(input, adapter)).isError).toBe(true);
    expect(await db.select().from(officeMessages)).toHaveLength(1);
  });
});
