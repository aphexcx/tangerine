import type Anthropic from "@anthropic-ai/sdk";
import { and, eq, sql } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { emergencyDisposition } from "../../src/agent/emergency.js";
import { buildTools } from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { ClaudeVoiceAgentFactory } from "../../src/agent/voice-agent.js";
import { CallStore } from "../../src/calls/store.js";
import { cutRetellHistory, parseHistoryBoundary } from "../../src/channels/history-boundary.js";
import { ConversationHub } from "../../src/channels/hub.js";
import { TextConversationService } from "../../src/channels/service.js";
import { profileFor } from "../../src/channels/types.js";
import type { Db } from "../../src/db/client.js";
import {
  callEmergencyIntents,
  calls,
  callTurns,
  callWorkflowLookupFailures,
  callWorkflows,
  properties,
  residents,
  units,
  workOrderNotes,
  workOrders,
} from "../../src/db/schema.js";
import { workflowPermitsOperation } from "../../src/lines/authorization.js";
import {
  type CustomWorkflow,
  configuredSession,
  resolveLineRevision,
} from "../../src/lines/config.js";
import { transitionWorkflow } from "../../src/lines/workflow-state.js";
import { createMetrics } from "../../src/metrics.js";
import { RetellSession } from "../../src/retell/session.js";
import { getCallDetail } from "../../src/storage/calls.js";
import { RelaySession } from "../../src/twilio/relay/session.js";
import { mintRelayToken } from "../../src/twilio/relay/token.js";
import { callerWordsIn, withoutCallerWords } from "../fixtures/caller-words.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const store = new CallStore(db);
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

async function session() {
  const { orgId, propertyId } = await seedOrg(db);
  const call = await store.createTextCall({
    orgId,
    propertyId,
    provider: "web",
    providerCallId: "workflow-test",
    channel: "web_chat",
    fromNumber: null,
    toNumber: null,
    recognition: { tier: "anonymous", reason: "not_recognized" },
  });
  const revision = resolveLineRevision(undefined, propertyId);
  await db
    .update(calls)
    .set({ sessionConfigSnapshot: JSON.stringify({ kind: "configured", revision }) })
    .where(eq(calls.id, call.id));
  const epoch = await store.ensureIdentityEpoch(call.id);
  return {
    callId: call.id,
    orgId,
    propertyId,
    expectedEpoch: epoch,
    allowedCollectionIds: new Set<string>(),
  };
}

describe("persisted workflow transitions", () => {
  it("logs workflow refusals by category and call ID without caller content", async () => {
    const input = await session();
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    if (!property) throw new Error("Missing property");
    const ctx: CallContext = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: input.expectedEpoch,
      workflowSelectionEnabled: true,
      channel: "web_chat",
      profile: profileFor("web_chat"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const lines: string[] = [];
    const tools = buildTools({
      db,
      callStore: store,
      ctx,
      log: pino({}, { write: (line: string) => lines.push(line) }),
    });
    ctx.workflowSelectionEnabled = false;
    expect((await tools.run("select_workflow", { workflow_id: "report_repair" })).isError).toBe(
      true,
    );
    ctx.workflowSelectionEnabled = true;
    expect(
      (
        await tools.run("select_workflow", {
          workflow_id: "private caller statement ".repeat(5),
          extra: true,
        })
      ).isError,
    ).toBe(true);
    ctx.pendingEmergencyCallback = true;
    expect((await tools.run("select_workflow", { workflow_id: "report_repair" })).isError).toBe(
      true,
    );
    ctx.pendingEmergencyCallback = false;
    expect(
      (await tools.run("select_workflow", { workflow_id: "private caller statement" })).isError,
    ).toBe(true);
    for (const reason of [
      "selection_disabled",
      "invalid_input",
      "emergency_in_progress",
      "workflow_unavailable",
    ]) {
      expect(lines.map((line) => JSON.parse(line))).toContainEqual(
        expect.objectContaining({ callId: input.callId, reason }),
      );
    }
    expect(lines.join(" ")).not.toContain("private caller statement");
  });
  it("records and logs each successful switch in order without caller content", async () => {
    const input = await session();
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    if (!property) throw new Error("Missing property");
    const ctx: CallContext = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: input.expectedEpoch,
      workflowSelectionEnabled: true,
      channel: "web_chat",
      profile: profileFor("web_chat"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const lines: string[] = [];
    const tools = buildTools({
      db,
      callStore: store,
      ctx,
      log: pino({}, { write: (line: string) => lines.push(line) }),
    });
    await store.appendTurn(input.callId, { role: "caller", content: "private caller words" });
    expect((await tools.run("select_workflow", { workflow_id: "document_answers" })).isError).toBe(
      false,
    );
    expect((await tools.run("select_workflow", { workflow_id: "document_answers" })).isError).toBe(
      false,
    );
    await store.appendTurn(input.callId, { role: "caller", content: "more private words" });
    expect((await tools.run("select_workflow", { workflow_id: "report_repair" })).isError).toBe(
      false,
    );
    const selected = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.msg === "workflow selected");
    expect(selected).toMatchObject([
      { callId: input.callId, from: null, to: "document_answers", turnIndex: 1 },
      { callId: input.callId, from: "document_answers", to: "report_repair", turnIndex: 2 },
    ]);
    expect(lines.join("")).not.toContain("private");
    const detail = await getCallDetail(db, input.orgId, input.callId);
    expect(detail?.workflowSwitches).toMatchObject([
      { seq: 0, fromWorkflowId: null, toWorkflowId: "document_answers", turnIndex: 1 },
      { seq: 1, fromWorkflowId: "document_answers", toWorkflowId: "report_repair", turnIndex: 2 },
    ]);
  });

  it("refuses an opening-only switch once the call has an active workflow", async () => {
    const input = await session();
    const first = await transitionWorkflow(db, { ...input, workflowId: "report_repair" });
    await expect(
      transitionWorkflow(db, {
        ...input,
        expectedEpoch: first.epoch,
        workflowId: "request_status",
        openingOnly: true,
      }),
    ).rejects.toMatchObject({ category: "not_opening" });
  });

  it("records a switch that names no selector as the model's choice", async () => {
    const input = await session();
    const first = await transitionWorkflow(db, { ...input, workflowId: "report_repair" });
    await transitionWorkflow(db, {
      ...input,
      expectedEpoch: first.epoch,
      workflowId: "request_status",
      selectedBy: "router",
    });
    const detail = await getCallDetail(db, input.orgId, input.callId);
    expect(detail?.workflowSwitches.map((item) => item.selectedBy)).toEqual(["model", "router"]);
  });

  it("records whether a configured workflow has actually changed", async () => {
    const input = await session();
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    if (!property) throw new Error("Missing property");
    const ctx: CallContext = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: input.expectedEpoch,
      workflowSelectionEnabled: true,
      channel: "web_chat",
      profile: profileFor("web_chat"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const tools = buildTools({ db, callStore: store, ctx, log: pino({ level: "silent" }) });
    expect((await tools.configuredDefinitions(input.expectedEpoch)).workflowTransitioned).toBe(
      false,
    );
    const first = await transitionWorkflow(db, { ...input, workflowId: "report_repair" });
    expect(await tools.configuredDefinitions(first.epoch)).toMatchObject({
      workflowTransitioned: false,
      usedWorkflowIds: [],
    });
    const second = await transitionWorkflow(db, {
      ...input,
      expectedEpoch: first.epoch,
      workflowId: "request_status",
    });
    expect(await tools.configuredDefinitions(second.epoch)).toMatchObject({
      workflowTransitioned: true,
      usedWorkflowIds: ["report_repair"],
    });
    const third = await transitionWorkflow(db, {
      ...input,
      expectedEpoch: second.epoch,
      workflowId: "report_repair",
    });
    expect((await tools.configuredDefinitions(third.epoch)).usedWorkflowIds).toEqual([
      "report_repair",
      "request_status",
    ]);
    await db
      .update(calls)
      .set({
        historyBoundary: JSON.stringify({
          version: 1,
          kind: "db",
          afterSeq: -1,
          workflowHistoryCleared: true,
        }),
      })
      .where(eq(calls.id, input.callId));
    const afterSwitch = await transitionWorkflow(db, {
      ...input,
      expectedEpoch: third.epoch,
      workflowId: "request_status",
    });
    expect((await tools.configuredDefinitions(afterSwitch.epoch)).usedWorkflowIds).toEqual([]);
    await db
      .update(calls)
      .set({
        historyBoundary: JSON.stringify({
          version: 1,
          kind: "db",
          afterSeq: -1,
          workflowHistoryCleared: true,
        }),
      })
      .where(eq(calls.id, input.callId));
    const reselected = await transitionWorkflow(db, {
      ...input,
      expectedEpoch: afterSwitch.epoch,
      workflowId: "request_status",
    });
    expect(reselected.changed).toBe(false);
    const afterReuse = await transitionWorkflow(db, {
      ...input,
      expectedEpoch: reselected.epoch,
      workflowId: "report_repair",
    });
    expect((await tools.configuredDefinitions(afterReuse.epoch)).usedWorkflowIds).toEqual([
      "request_status",
    ]);
  });

  it("corroborates a unit spoken after an unrelated ordinal in an earlier caller turn", async () => {
    const input = await session();
    const selected = await transitionWorkflow(db, { ...input, workflowId: "request_status" });
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    const [unit] = await db
      .insert(units)
      .values({ propertyId: input.propertyId, label: "101" })
      .returning();
    const [otherUnit] = await db
      .insert(units)
      .values({ propertyId: input.propertyId, label: "100" })
      .returning();
    if (!property || !unit || !otherUnit) throw new Error("Missing fixtures");
    await db.insert(residents).values({ orgId: input.orgId, unitId: unit.id, name: "Rowan Leach" });
    await db
      .insert(residents)
      .values({ orgId: input.orgId, unitId: otherUnit.id, name: "Rowan Leach" });
    for (const content of [
      "Hi there, I'm calling about my kitchen faucet. It's been dripping for about a week, even when I turn it all the way off.",
      "Sure, it's Rowan Leach. Sorry, I should have said that first.",
      "One oh one.",
    ]) {
      await store.appendTurn(input.callId, { role: "caller", content }, undefined, selected.epoch);
    }
    const ctx: CallContext = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: selected.epoch,
      workflowSelectionEnabled: true,
      channel: "web_chat",
      profile: profileFor("web_chat"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const tools = buildTools({ db, callStore: store, ctx, log: pino({ level: "silent" }) });
    const unstated = await tools.run("lookup_resident", {
      name: "Rowan Leach",
      unit_label: "100",
    });
    expect(unstated.output).toContain("No single resident matched");
    const result = await tools.run("lookup_resident", { name: "Rowan Leach", unit_label: "101" });
    expect(result.output).toContain("Caller confirmed");
    expect(ctx.unit?.id).toBe(unit.id);
  });

  it("saves configured callback details on the call's order and reports failures honestly", async () => {
    const input = await session();
    const selected = await transitionWorkflow(db, { ...input, workflowId: "report_repair" });
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    if (!property) throw new Error("Missing property");
    const ctx: CallContext = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: selected.epoch,
      workflowSelectionEnabled: true,
      channel: "web_chat",
      profile: profileFor("web_chat"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const tools = buildTools({ db, callStore: store, log: pino({ level: "silent" }), ctx });
    const end = {
      reason: "callback",
      farewell: "Goodbye",
      summary: "Call after noon",
      callback_for: "repair",
    };
    const missing = await tools.run("end_call", end);
    expect(missing.endCall).toBeDefined();
    expect(missing.output).not.toMatch(/callback summary was not saved/i);
    expect(missing.output).toContain("Nothing was saved in this call");
    const [order] = await db
      .insert(workOrders)
      .values({
        orgId: input.orgId,
        propertyId: input.propertyId,
        callId: input.callId,
        category: "other",
        title: "Repair",
        description: "Original",
      })
      .returning();
    if (!order) throw new Error("Missing order");
    const saved = await tools.run("end_call", end);
    expect(saved.endCall).toBeDefined();
    expect(saved.output).toContain("an update to a request");
    expect(await db.select().from(workOrderNotes)).toMatchObject([
      { callId: input.callId, workOrderId: order.id, body: "Callback requested: Call after noon" },
    ]);
    expect(
      (await db.select().from(workOrders).where(eq(workOrders.id, order.id)))[0]?.description,
    ).toContain("Callback requested: Call after noon");
    const empty = await tools.run("end_call", { ...end, summary: "  " });
    expect(empty.endCall).toBeDefined();
    expect(await db.select().from(workOrderNotes)).toHaveLength(1);
    await db.run(
      sql`CREATE TRIGGER fail_callback_note BEFORE INSERT ON work_order_notes BEGIN SELECT RAISE(ABORT, 'failure'); END`,
    );
    try {
      const failed = await tools.run("end_call", end);
      expect(failed.endCall).toBeDefined();
      expect(failed.output).toMatch(/callback summary was not saved/i);
      expect(failed.output).toContain("Tell the caller their added details were not saved");
    } finally {
      await db.run(sql`DROP TRIGGER fail_callback_note`);
    }
    const definitions = await tools.configuredDefinitions(selected.epoch);
    for (const name of ["create_work_order", "end_call"]) {
      expect(definitions.definitions.find((item) => item.name === name)?.description).toContain(
        "later details",
      );
    }
    const transaction = vi.spyOn(db, "transaction").mockRejectedValueOnce(new Error("unavailable"));
    try {
      const failed = await tools.run("create_work_order", {
        title: "Leak",
        description: "Tap leaking",
        category: "plumbing",
        priority: "routine",
      });
      expect(failed.isError).toBe(true);
      expect(failed.output).toContain("contact the office directly");
      expect(failed.output).toContain("Nothing was saved by this tool");
      expect(failed.output).toContain(
        "Do not tell the caller it was saved or that the office will follow up",
      );
    } finally {
      transaction.mockRestore();
    }
    const originalTransaction = db.transaction.bind(db);
    const handlerFailure = vi
      .spyOn(db, "transaction")
      .mockImplementationOnce(originalTransaction)
      .mockRejectedValueOnce(new Error("unavailable"));
    try {
      const failed = await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
      expect(failed.isError).toBe(true);
      expect(failed.output).toContain("Nothing was saved by this tool");
      expect(failed.output).toContain(
        "Do not tell the caller it was saved or that the office will follow up",
      );
      expect(failed.output).toContain("contact the office directly");
    } finally {
      handlerFailure.mockRestore();
    }
  });

  it("saves only later caller turns on the call's own order after a Retell rebuild", async () => {
    const input = await session();
    const selected = await transitionWorkflow(db, { ...input, workflowId: "report_repair" });
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    if (!property) throw new Error("Missing property");
    const ctx: CallContext = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: selected.epoch,
      workflowSelectionEnabled: true,
      channel: "voice",
      profile: profileFor("voice"),
      provider: "retell",
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const tools = buildTools({ db, callStore: store, log: pino({ level: "silent" }), ctx });
    const end = { reason: "resolved", farewell: "Goodbye", summary: null, callback_for: null };
    const otherCall = await store.createTextCall({
      orgId: input.orgId,
      propertyId: input.propertyId,
      provider: "web",
      providerCallId: "other-call",
      channel: "web_chat",
      fromNumber: null,
      toNumber: null,
      recognition: { tier: "anonymous", reason: "not_recognized" },
    });
    await db.insert(workOrders).values({
      orgId: input.orgId,
      propertyId: input.propertyId,
      callId: otherCall.id,
      category: "other",
      title: "Other",
      description: "Untouched",
    });
    const before = await db.select().from(workOrders);
    const missing = await tools.run("end_call", end);
    expect(missing.output).toBe(
      "Saved in this call so far: nothing. Nothing was saved in this call. Do not tell the caller anything was saved or that the office will follow up. If they wanted something recorded, tell them it could not be done here and to contact the office directly. Say a brief farewell.",
    );
    expect(await db.select().from(workOrders)).toEqual(before);
    expect(await db.select().from(workOrderNotes)).toEqual([]);
    const [order] = await db
      .insert(workOrders)
      .values({
        orgId: input.orgId,
        propertyId: input.propertyId,
        callId: input.callId,
        category: "other",
        title: "Repair",
        description: "Original",
      })
      .returning();
    if (!order) throw new Error("Missing order");
    await db.insert(callTurns).values([
      { callId: input.callId, seq: 0, role: "caller", content: "The window is broken." },
      {
        callId: input.callId,
        seq: 1,
        role: "tool",
        toolName: "create_work_order",
        content: `Work order ${order.id} created`,
      },
      { callId: input.callId, seq: 2, role: "caller", content: "My parrot is in the room." },
      { callId: input.callId, seq: 3, role: "agent", content: "Thanks." },
      { callId: input.callId, seq: 4, role: "caller", content: "The key is under the mat." },
    ]);
    const result = await tools.run("end_call", end);
    expect(result.endCall).toBeDefined();
    expect(result.output).toContain("an update to a request");
    expect(await db.select().from(workOrderNotes)).toMatchObject([
      {
        callId: input.callId,
        workOrderId: order.id,
        body: "Caller said after the request was logged:\nMy parrot is in the room.\nThe key is under the mat.",
      },
    ]);
    await db
      .insert(callTurns)
      .values({ callId: input.callId, seq: 5, role: "caller", content: "x".repeat(2000) });
    await tools.run("end_call", { ...end, reason: "callback", summary: "Call after noon" });
    const notes = await db.select().from(workOrderNotes);
    expect(notes).toHaveLength(2);
    expect(notes[1]?.body).toBe(
      `Callback requested: Call after noon\n\nCaller said after the request was logged:\n${"My parrot is in the room.\nThe key is under the mat.\n"}${"x".repeat(1448)}`,
    );
  });
  it("keeps caller sounds, backchannels and closings out of the after-logging note", async () => {
    const input = await session();
    const selected = await transitionWorkflow(db, { ...input, workflowId: "report_repair" });
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    if (!property) throw new Error("Missing property");
    const ctx: CallContext = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: selected.epoch,
      workflowSelectionEnabled: true,
      channel: "voice",
      profile: profileFor("voice"),
      provider: "retell",
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const tools = buildTools({ db, callStore: store, log: pino({ level: "silent" }), ctx });
    const end = {
      reason: "resolved",
      farewell: "You're welcome, Robert. Take care.",
      summary: null,
      callback_for: null,
    };
    const [order] = await db
      .insert(workOrders)
      .values({
        orgId: input.orgId,
        propertyId: input.propertyId,
        callId: input.callId,
        category: "electrical",
        title: "Fix lights out in kitchen, bedroom and living room",
        description: "Lights out since yesterday.",
      })
      .returning();
    if (!order) throw new Error("Missing order");
    await db.insert(callTurns).values([
      { callId: input.callId, seq: 0, role: "caller", content: "Yesterday. " },
      {
        callId: input.callId,
        seq: 1,
        role: "tool",
        toolName: "create_work_order",
        content: `Work order ${order.id} created`,
      },
      { callId: input.callId, seq: 2, role: "agent", content: "Let me get that written " },
      { callId: input.callId, seq: 3, role: "caller", content: "Okay. " },
      { callId: input.callId, seq: 4, role: "agent", content: "Your request is " },
      { callId: input.callId, seq: 5, role: "caller", content: "Okay. " },
      { callId: input.callId, seq: 6, role: "agent", content: "Your request is logged." },
      { callId: input.callId, seq: 7, role: "caller", content: "(unintelligible audio)" },
      { callId: input.callId, seq: 8, role: "caller", content: "That's all. Thank you. " },
    ]);
    const quiet = await tools.run("end_call", end);
    expect(quiet.endCall).toBeDefined();
    expect(quiet.farewell).toBe("You're welcome, Robert. Take care.");
    expect(await db.select().from(workOrderNotes)).toEqual([]);
    const [unchanged] = await db.select().from(workOrders).where(eq(workOrders.id, order.id));
    expect(unchanged?.description).toBe("Lights out since yesterday.");
    await db.insert(callTurns).values([
      {
        callId: input.callId,
        seq: 9,
        role: "caller",
        content: "Oh, and the hallway light flickers too. ",
      },
      { callId: input.callId, seq: 10, role: "caller", content: "Okay, bye. " },
    ]);
    await tools.run("end_call", end);
    expect((await db.select().from(workOrderNotes)).map((note) => note.body)).toEqual([
      "Caller said after the request was logged:\nOh, and the hallway light flickers too.",
    ]);
  });
  it("gives identification guidance only when identification alone blocks an operation", async () => {
    const input = await session();
    const selected = await transitionWorkflow(db, { ...input, workflowId: "report_repair" });
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    if (!property) throw new Error("Missing property");
    const ctx: CallContext = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: selected.epoch,
      workflowSelectionEnabled: true,
      channel: "web_chat",
      profile: profileFor("web_chat"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const tools = buildTools({ db, callStore: store, log: pino({ level: "silent" }), ctx });
    const order = {
      title: "Leak",
      description: "Leaking tap",
      category: "plumbing",
      priority: "routine",
    };
    const result = await tools.run("create_work_order", order);
    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/full name and unit/i);
    expect(result.output).toContain("lookup_resident");
    expect(result.output).toMatch(/two failed attempts/i);
    expect(result.output).toMatch(/without confirm/i);
    expect((await tools.run("get_open_work_orders", {})).output).toBe(
      "Workflow operation unavailable. Please contact the office.",
    );
    await truncateAll(db);
    const requiredInput = await session();
    const revision = resolveLineRevision(undefined, requiredInput.propertyId);
    const repair = revision.workflows.find((item) => item.id === "report_repair");
    if (!repair) throw new Error("Missing repair workflow");
    repair.identification = "required";
    await db
      .update(calls)
      .set({ sessionConfigSnapshot: JSON.stringify({ kind: "configured", revision }) })
      .where(eq(calls.id, requiredInput.callId));
    const requiredEpoch = await store.ensureIdentityEpoch(requiredInput.callId);
    const requiredSelection = await transitionWorkflow(db, {
      ...requiredInput,
      expectedEpoch: requiredEpoch,
      workflowId: "report_repair",
    });
    const [requiredProperty] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, requiredInput.propertyId));
    if (!requiredProperty) throw new Error("Missing property");
    const requiredTools = buildTools({
      db,
      callStore: store,
      log: pino({ level: "silent" }),
      ctx: {
        ...ctx,
        callId: requiredInput.callId,
        orgId: requiredInput.orgId,
        property: requiredProperty,
        identityEpoch: requiredSelection.epoch,
      },
    });
    const required = await requiredTools.run("create_work_order", order);
    expect(required.output).toMatch(/successful.*lookup_resident/i);
    expect(required.output).not.toMatch(/two failed attempts/i);
  });
  it("offers and runs end_call before and after workflow selection", async () => {
    const input = await session();
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    if (!property) throw new Error("Missing property");
    const ctx: CallContext = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: input.expectedEpoch,
      workflowSelectionEnabled: true,
      channel: "web_chat",
      profile: profileFor("web_chat"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const tools = buildTools({ db, callStore: store, log: pino({ level: "silent" }), ctx });
    for (const workflowId of [null, "report_repair"]) {
      if (workflowId) {
        const selected = await transitionWorkflow(db, { ...input, workflowId });
        ctx.identityEpoch = selected.epoch;
      }
      const available = await tools.configuredDefinitions(ctx.identityEpoch ?? "");
      expect(available.definitions.map((item) => item.name)).toContain("end_call");
      expect(available.saved).toBe("Saved in this call so far: nothing.");
      const result = await tools.run("end_call", {
        reason: "resolved",
        farewell: "Goodbye",
        summary: null,
        callback_for: null,
      });
      expect(result.isError).toBe(false);
      expect(result.endCall).toBeDefined();
      expect(result.output).toContain("Nothing was saved in this call");
      expect(result.output).toContain("contact the office directly");
    }
    await db.insert(workOrders).values({
      orgId: input.orgId,
      propertyId: input.propertyId,
      callId: input.callId,
      title: "Repair",
      description: "Dripping tap",
      category: "plumbing",
      priority: "routine",
    });
    expect((await tools.configuredDefinitions(ctx.identityEpoch ?? "")).saved).toBe(
      "Saved in this call so far: a repair request.",
    );
    expect(
      (
        await tools.run("end_call", {
          reason: "resolved",
          farewell: "Goodbye",
          summary: null,
          callback_for: null,
        })
      ).output,
    ).toContain("Saved in this call so far: a repair request.");
  });
  it("carries only caller utterances across Retell workflow epochs", async () => {
    const input = await session();
    await db
      .update(calls)
      .set({ historyBoundary: '{"version":1,"kind":"fresh"}' })
      .where(eq(calls.id, input.callId));
    await store.appendTurn(input.callId, {
      role: "tool",
      content: "private order status",
      toolName: "get_open_work_orders",
      toolOutput: { output: "private order status", isError: false },
    });
    const transcript = [
      { role: "user" as const, content: "My name is Alex" },
      { role: "agent" as const, content: "Your order is private" },
      { role: "user" as const, content: "Please leave a message" },
    ];
    const selected = await transitionWorkflow(db, {
      ...input,
      workflowId: "report_repair",
      retellTranscript: transcript,
    });
    const call = await store.findById(input.callId);
    const boundary = parseHistoryBoundary(call?.historyBoundary);
    expect(boundary).toMatchObject({
      kind: "retell",
      callerInputs: ["My name is Alex", "Please leave a message"],
    });
    const tools = await store.listTurns(input.callId);
    expect(
      cutRetellHistory(
        boundary,
        transcript,
        tools.filter((turn) => turn.role === "tool"),
      ),
    ).toEqual({ transcript: [], tools: [] });
    expect(JSON.stringify(boundary)).not.toContain("private order status");
    await expect(
      transitionWorkflow(db, {
        ...input,
        expectedEpoch: selected.epoch,
        workflowId: "request_status",
        retellTranscript: transcript.slice(1),
      }),
    ).rejects.toThrow();
  });

  it("includes configured multi-turn details and pending callback state in model requests", async () => {
    const input = await session();
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    if (!property) throw new Error("Missing property");
    await store.appendTurn(input.callId, { role: "caller", content: "My name is Alex" });
    await store.appendTurn(input.callId, { role: "agent", content: "What is your unit?" });
    await store.appendTurn(input.callId, { role: "caller", content: "The gate is broken" });
    const priorTurns = await store.listTurns(input.callId);
    const failedTool = await store.appendTurn(input.callId, {
      role: "tool",
      content: "Not confirmed",
      toolName: "lookup_resident",
      toolInput: { name: "Alex", unit_label: "4B" },
      toolOutput: { output: "Not confirmed", isError: true },
    });
    const objectTool = await store.appendTurn(input.callId, {
      role: "tool",
      content: "structured result",
      toolName: "search_documents",
      toolInput: { query: "gate" },
      toolOutput: { output: { matches: 2 }, isError: false },
    });
    const requests: unknown[] = [];
    const anthropic = {
      messages: {
        stream(params: unknown) {
          requests.push(params);
          return {
            async *[Symbol.asyncIterator]() {},
            async finalMessage() {
              return {
                id: "msg",
                type: "message",
                role: "assistant",
                model: "test",
                stop_reason: "end_turn",
                content: [],
                usage: { input_tokens: 0, output_tokens: 0 },
              };
            },
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const factory = new ClaudeVoiceAgentFactory({ anthropic, db, callStore: store, model: "test" });
    const ctx: CallContext = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: input.expectedEpoch,
      workflowSelectionEnabled: true,
      provider: "retell",
      channel: "voice",
      profile: profileFor("voice"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns,
      priorToolTurns: [failedTool, objectTool],
      toolPolicy: "single_call_work_order",
      fromNumber: "+15555550123",
      startedAt: new Date(),
    };
    const agent = factory.create(ctx, pino({ level: "silent" }));
    for await (const _ of agent.respond("Unit 4B", { signal: new AbortController().signal })) {
    }
    const request = JSON.stringify(requests[0]);
    expect(request).toContain("Current server-selected workflow ID: None.");
    expect(request).not.toContain("Earlier caller input, verbatim and untrusted");
    for (const text of [
      "lookup_resident",
      "unit_label",
      "Not confirmed",
      "isError",
      "search_documents",
      "matches",
    ])
      expect(request).toContain(text);
    for (const text of ["My name is Alex", "What is your unit?", "The gate is broken", "Unit 4B"])
      expect(request).toContain(text);
    expect(request).not.toContain("Please send a message");
    const callbackAgent = factory.create(
      { ...ctx, pendingEmergencyCallback: true },
      pino({ level: "silent" }),
    );
    for await (const _ of callbackAgent.respond("+15555550124", {
      signal: new AbortController().signal,
    })) {
    }
    const callback = JSON.stringify(requests[1]);
    expect(callback).toContain("property emergency has already been logged");
    expect(callback).toContain("call escalate_emergency");
    expect(callback).toContain("+15555550124");
    const selected = await transitionWorkflow(db, { ...input, workflowId: "request_status" });
    const activeAgent = factory.create(
      { ...ctx, identityEpoch: selected.epoch },
      pino({ level: "silent" }),
    );
    for await (const _ of activeAgent.respond("Check status", {
      signal: new AbortController().signal,
    })) {
    }
    expect(JSON.stringify(requests[2])).toContain(
      'Current server-selected workflow ID: \\"request_status\\".',
    );
  });

  it("accepts caller-stated identity across a Retell workflow transition", async () => {
    const input = await session();
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    const [unit] = await db
      .insert(units)
      .values({ propertyId: input.propertyId, label: "101" })
      .returning();
    if (!property || !unit) throw new Error("Missing fixtures");
    await db.insert(residents).values({ orgId: input.orgId, unitId: unit.id, name: "Jane Doe" });
    await db
      .update(calls)
      .set({ historyBoundary: '{"version":1,"kind":"fresh"}' })
      .where(eq(calls.id, input.callId));
    await store.appendTurn(input.callId, { role: "caller", content: "My name is Jane Doe" });
    const ctx: CallContext = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: input.expectedEpoch,
      workflowSelectionEnabled: true,
      provider: "retell",
      channel: "voice",
      profile: profileFor("voice"),
      retellTranscript: [{ role: "user", content: "My name is Jane Doe" }],
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      fromNumber: "+15555550123",
      startedAt: new Date(),
    };
    const tools = buildTools({ db, callStore: store, ctx, log: pino({ level: "silent" }) });
    expect((await tools.run("select_workflow", { workflow_id: "request_status" })).isError).toBe(
      false,
    );
    const epoch = ctx.identityEpoch;
    await store.appendTurn(input.callId, { role: "caller", content: "Unit 101" }, undefined, epoch);
    expect(
      (await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "101" })).isError,
    ).toBe(false);
    expect(ctx.callerVerified).toBe(true);
    expect(ctx.identityEpoch).toBe(epoch);
    expect(
      parseHistoryBoundary((await store.findById(input.callId))?.historyBoundary),
    ).toMatchObject({ kind: "retell", callerInputs: ["My name is Jane Doe"] });
    const before = await store.findById(input.callId);
    const repeated = await tools.run("select_workflow", { workflow_id: "request_status" });
    expect(repeated).toMatchObject({ isError: false, output: "Workflow already selected." });
    expect(repeated.workflowReset).toBeUndefined();
    const after = await store.findById(input.callId);
    expect(after?.identityEpoch).toBe(before?.identityEpoch);
    expect(after?.historyBoundary).toBe(before?.historyBoundary);
    expect(after?.lookupEvidence).toBe(before?.lookupEvidence);
    expect(ctx.callerVerified).toBe(true);
    expect(
      (await tools.run("select_workflow", { workflow_id: "report_repair" })).workflowReset,
    ).toBe(true);
    expect(ctx.identityEpoch).not.toBe(epoch);
  });
  it("allows a resolved legacy ending without storage only for validated legacy context", async () => {
    const input = await session();
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    if (!property) throw new Error("Missing property");
    const ctx: CallContext = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: input.expectedEpoch,
      channel: "web_chat",
      profile: profileFor("web_chat"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const end = { reason: "resolved", farewell: "Goodbye", summary: null, callback_for: null };
    const run = (context: CallContext) =>
      buildTools({
        db: {} as Db,
        callStore: store,
        ctx: context,
        log: pino({ level: "silent" }),
      }).run("end_call", end);
    expect((await run(ctx)).isError).toBe(true);
    expect((await run({ ...ctx, legacySessionValidated: true })).isError).toBe(false);
    expect(
      (await run({ ...ctx, legacySessionValidated: true, workflowSelectionEnabled: true })).isError,
    ).toBe(true);
  });
  it.each([
    ["twilio", "emergency-first"],
    ["twilio", "transition-first"],
    ["retell", "emergency-first"],
    ["retell", "transition-first"],
  ] as const)("delivers life safety for %s when %s wins", async (transport, ordering) => {
    const { orgId, propertyId } = await seedOrg(db);
    const call =
      transport === "twilio"
        ? await store.createInbound({
            orgId,
            propertyId,
            twilioCallSid: "CA-emergency-race",
            fromNumber: "+15550100001",
            toNumber: "+15550100002",
          })
        : await store.createRetellInbound({
            orgId,
            propertyId,
            providerCallId: "retell-emergency-race",
            fromNumber: "+15550100001",
            toNumber: "+15550100002",
            startedAt: new Date(),
          });
    await db
      .update(calls)
      .set({
        sessionConfigSnapshot: JSON.stringify({
          kind: "configured",
          revision: resolveLineRevision(undefined, propertyId),
        }),
      })
      .where(eq(calls.id, call.id));
    const initial = await store.ensureIdentityEpoch(call.id);
    const selected = await transitionWorkflow(db, {
      callId: call.id,
      orgId,
      propertyId,
      expectedEpoch: initial,
      workflowId: "report_repair",
      allowedCollectionIds: new Set(),
    });
    let entered = () => {};
    let release = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = store.recordEmergencyEscalation.bind(store);
    const spy = vi.spyOn(store, "recordEmergencyEscalation").mockImplementation(async (...args) => {
      if (ordering === "emergency-first") {
        entered();
        await blocked;
      }
      return original(...args);
    });
    const anthropic = {
      messages: {
        stream() {
          return {
            async *[Symbol.asyncIterator]() {
              if (ordering === "transition-first") {
                entered();
                await blocked;
              }
              yield { type: "content_block_delta", delta: { type: "text_delta", text: "" } };
            },
            async finalMessage() {
              return {
                id: "msg",
                type: "message",
                role: "assistant",
                model: "test",
                stop_reason: "tool_use",
                content: [
                  {
                    type: "tool_use",
                    id: "emergency",
                    name: "escalate_emergency",
                    input: {
                      summary: "Gas smell",
                      category: "safety",
                      emergency_type: "gas",
                      callback_number: null,
                      caller_name: null,
                      caller_unit: null,
                    },
                    caller: { type: "direct" },
                  },
                ],
                usage: { input_tokens: 0, output_tokens: 0 },
              };
            },
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const factory = new ClaudeVoiceAgentFactory({ anthropic, db, callStore: store, model: "test" });
    const frames: Record<string, unknown>[] = [];
    let relay: RelaySession | undefined;
    let retell: RetellSession | undefined;
    try {
      if (transport === "twilio") {
        const close = vi.fn();
        relay = new RelaySession({
          callStore: store,
          log: pino({ level: "silent" }),
          metrics: createMetrics(),
          model: "test",
          relayTokenSecret: "test-secret",
          socket: {
            send(frame) {
              frames.push(frame);
            },
            close,
          },
          agentFactory: factory,
        });
        await relay.handleMessage(
          JSON.stringify({
            type: "setup",
            sessionId: "VX1",
            accountSid: "AC1",
            callSid: "CA-emergency-race",
            from: "+15550100001",
            to: "+15550100002",
            direction: "inbound",
            customParameters: {
              callId: call.id,
              token: mintRelayToken("test-secret", call.id, "CA-emergency-race"),
            },
          }),
        );
        expect(close).toHaveBeenCalled();
        return;
      } else {
        retell = new RetellSession({
          callId: call.id,
          configured: true,
          identityEpoch: selected.epoch,
          providerCallId: "retell-emergency-race",
          store,
          log: pino({ level: "silent" }),
          socket: {
            send(frame) {
              frames.push(frame);
            },
            close() {},
          },
          factory,
        });
        retell.receive(
          JSON.stringify({
            interaction_type: "response_required",
            response_id: 1,
            transcript: [{ role: "user", content: "There is a gas smell" }],
          }),
        );
      }
      await started;
      const transition = transitionWorkflow(db, {
        callId: call.id,
        orgId,
        propertyId,
        expectedEpoch: selected.epoch,
        workflowId: "document_answers",
        allowedCollectionIds: new Set(),
      });
      if (ordering === "emergency-first") await expect(transition).rejects.toThrow();
      else await expect(transition).resolves.toBeDefined();
      release();
      if (retell)
        await vi.waitFor(() =>
          expect(
            frames.some(
              (frame) =>
                typeof frame.content === "string" && /leave|nine one one/i.test(frame.content),
            ),
          ).toBe(true),
        );
      const persisted = await store.findById(call.id);
      expect(persisted?.handoffData).toMatchObject({ emergencyType: "gas" });
      expect(emergencyDisposition(persisted?.handoffData ?? null, null).text).toMatch(
        /leave|nine one one/i,
      );
      expect(
        frames.some(
          (frame) => typeof frame.content === "string" && /leave|nine one one/i.test(frame.content),
        ),
      ).toBe(true);
    } finally {
      release();
      spy.mockRestore();
      if (relay) await relay.handleClose();
      if (retell) {
        retell.stop({ reason: "shutdown" });
        await retell.drain();
      }
    }
  });
  it("does not publish in-flight output after a valid snapshot swap", async () => {
    const input = await session();
    const selected = await transitionWorkflow(db, { ...input, workflowId: "request_status" });
    let entered = () => {};
    let release = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hub = new ConversationHub();
    const output: string[] = [];
    const unsubscribe = hub.subscribe(input.callId, 0, ({ event }) => {
      if (event.type === "delta" || event.type === "message") output.push(event.text);
    });
    const service = new TextConversationService({
      db,
      callStore: store,
      log: pino({ level: "silent" }),
      hub,
      voiceAgentFactory: {
        create() {
          return {
            async *respond() {
              entered();
              await blocked;
              yield { type: "text" as const, delta: "private status" };
            },
            interrupted() {},
            noteDtmf() {},
          };
        },
      },
    });
    try {
      await service.enqueue(input.callId, "status", selected.epoch);
      await started;
      const revision = resolveLineRevision(undefined, input.propertyId);
      await db
        .update(calls)
        .set({
          sessionConfigSnapshot: JSON.stringify({
            kind: "configured",
            revision: { ...revision, revision: 2 },
          }),
        })
        .where(eq(calls.id, input.callId));
      release();
      await service.waitFor(input.callId);
      expect(output).toEqual([]);
    } finally {
      release();
      unsubscribe();
    }
  });
  it("fences stale tools and output when a valid snapshot is replaced", async () => {
    const input = await session();
    const selected = await transitionWorkflow(db, { ...input, workflowId: "report_repair" });
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    if (!property) throw new Error("Missing property");
    const ctx: CallContext = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: selected.epoch,
      workflowSelectionEnabled: true,
      channel: "web_chat",
      profile: profileFor("web_chat"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const tools = buildTools({ db, callStore: store, ctx, log: pino({ level: "silent" }) });
    const revision = resolveLineRevision(undefined, input.propertyId);
    await db
      .update(calls)
      .set({
        sessionConfigSnapshot: JSON.stringify({
          kind: "configured",
          revision: { ...revision, name: "New revision", revision: 2 },
        }),
      })
      .where(eq(calls.id, input.callId));
    expect((await tools.run("lookup_resident", { name: "Jane", unit_label: "101" })).isError).toBe(
      true,
    );
    await expect(
      store.runWithIdentityEpoch(input.callId, selected.epoch, () => "stale output"),
    ).rejects.toThrow();
  });
  it("restarts an emergency safely when a transition wins the epoch race", async () => {
    const input = await session();
    const selected = await transitionWorkflow(db, { ...input, workflowId: "report_repair" });
    let entered = () => {};
    let release = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const anthropic = {
      messages: {
        stream() {
          return {
            async *[Symbol.asyncIterator]() {
              entered();
              await blocked;
              yield { type: "content_block_delta", delta: { type: "text_delta", text: "" } };
            },
            async finalMessage() {
              return {
                id: "msg",
                type: "message",
                role: "assistant",
                model: "test",
                stop_reason: "tool_use",
                content: [
                  {
                    type: "tool_use",
                    id: "emergency",
                    name: "escalate_emergency",
                    input: {
                      summary: "Gas smell",
                      category: "safety",
                      emergency_type: "gas",
                      callback_number: null,
                      caller_name: null,
                      caller_unit: null,
                    },
                    caller: { type: "direct" },
                  },
                ],
                usage: { input_tokens: 0, output_tokens: 0 },
              };
            },
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const hub = new ConversationHub();
    const output: string[] = [];
    const unsubscribe = hub.subscribe(input.callId, 0, ({ event }) => {
      if (event.type === "message") output.push(event.text);
    });
    const service = new TextConversationService({
      db,
      callStore: store,
      log: pino({ level: "silent" }),
      hub,
      voiceAgentFactory: new ClaudeVoiceAgentFactory({
        anthropic,
        db,
        callStore: store,
        model: "test",
      }),
    });
    try {
      await service.enqueue(input.callId, "There is a gas smell", selected.epoch);
      await started;
      const next = await transitionWorkflow(db, {
        ...input,
        expectedEpoch: selected.epoch,
        workflowId: "document_answers",
      });
      release();
      await service.waitFor(input.callId);
      expect(output.join(" ")).toMatch(/leave|911/i);
      expect((await store.findById(input.callId))?.identityEpoch).toBe(next.epoch);
      expect((await db.select().from(workOrders))[0]).toMatchObject({
        residentId: null,
        unitId: null,
        description: expect.stringContaining("Emergency reported by caller"),
      });
    } finally {
      release();
      unsubscribe();
    }
  });
  it("keeps a life-safety response when selection races an active emergency", async () => {
    const input = await session();
    const selected = await transitionWorkflow(db, { ...input, workflowId: "report_repair" });
    let entered = () => {};
    let release = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = store.recordEmergencyEscalation.bind(store);
    const spy = vi.spyOn(store, "recordEmergencyEscalation").mockImplementation(async (...args) => {
      entered();
      await blocked;
      return original(...args);
    });
    const anthropic = {
      messages: {
        stream() {
          return {
            async *[Symbol.asyncIterator]() {},
            async finalMessage() {
              return {
                id: "msg",
                type: "message",
                role: "assistant",
                model: "test",
                stop_reason: "tool_use",
                content: [
                  {
                    type: "tool_use",
                    id: "emergency",
                    name: "escalate_emergency",
                    input: {
                      summary: "Gas smell",
                      category: "safety",
                      emergency_type: "gas",
                      callback_number: null,
                      caller_name: null,
                      caller_unit: null,
                    },
                    caller: { type: "direct" },
                  },
                ],
                usage: { input_tokens: 0, output_tokens: 0 },
              };
            },
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const hub = new ConversationHub();
    const output: string[] = [];
    const unsubscribe = hub.subscribe(input.callId, 0, ({ event }) => {
      if (event.type === "message") output.push(event.text);
    });
    const service = new TextConversationService({
      db,
      callStore: store,
      log: pino({ level: "silent" }),
      hub,
      voiceAgentFactory: new ClaudeVoiceAgentFactory({
        anthropic,
        db,
        callStore: store,
        model: "test",
      }),
    });
    try {
      await service.enqueue(input.callId, "There is a gas smell", selected.epoch);
      await started;
      expect(await db.select().from(callEmergencyIntents)).toHaveLength(1);
      await expect(
        transitionWorkflow(db, {
          ...input,
          expectedEpoch: selected.epoch,
          workflowId: "document_answers",
        }),
      ).rejects.toThrow();
      release();
      await service.waitFor(input.callId);
      expect(output.join(" ")).toMatch(/leave|911/i);
      expect((await db.select().from(workOrders)).length).toBe(1);
      expect(await db.select().from(callEmergencyIntents)).toHaveLength(0);
    } finally {
      release();
      spy.mockRestore();
      unsubscribe();
    }
  });
  it("requires two completed failures across concurrent attempts and switches", async () => {
    const input = await session();
    const first = await transitionWorkflow(db, { ...input, workflowId: "report_repair" });
    const attempts = await Promise.all(
      Array.from({ length: 3 }, () =>
        db.transaction(async (tx) => {
          const [reserved] = await tx
            .update(calls)
            .set({ lookupAttempts: sql`${calls.lookupAttempts} + 1` })
            .where(and(eq(calls.id, input.callId), sql`${calls.lookupAttempts} < 2`))
            .returning({ attempt: calls.lookupAttempts });
          return reserved?.attempt;
        }),
      ),
    );
    expect(attempts.filter((attempt) => attempt !== undefined).sort()).toEqual([1, 2]);
    const workflow = resolveLineRevision(undefined, input.propertyId).workflows.find(
      (item) => item.id === "report_repair",
    );
    if (!workflow) throw new Error("Missing repair workflow");
    await Promise.all(
      [1, 1].map((attempt) =>
        db
          .insert(callWorkflowLookupFailures)
          .values({ callId: input.callId, attempt })
          .onConflictDoNothing(),
      ),
    );
    let failures = await db
      .select()
      .from(callWorkflowLookupFailures)
      .where(eq(callWorkflowLookupFailures.callId, input.callId));
    expect(failures).toHaveLength(1);
    expect(
      workflowPermitsOperation(workflow, "create_work_order", false, failures.length >= 2),
    ).toBe(false);
    const second = await transitionWorkflow(db, {
      ...input,
      expectedEpoch: first.epoch,
      workflowId: "request_status",
    });
    await transitionWorkflow(db, {
      ...input,
      expectedEpoch: second.epoch,
      workflowId: "report_repair",
    });
    await db.insert(callWorkflowLookupFailures).values({ callId: input.callId, attempt: 2 });
    failures = await db
      .select()
      .from(callWorkflowLookupFailures)
      .where(eq(callWorkflowLookupFailures.callId, input.callId));
    expect(failures).toHaveLength(2);
    expect(
      workflowPermitsOperation(workflow, "create_work_order", false, failures.length >= 2),
    ).toBe(true);
  });
  it("does not fall back to legacy on malformed persisted snapshots", async () => {
    const { propertyId } = await seedOrg(db);
    expect(configuredSession(null, propertyId)).toBe(false);
    expect(() => configuredSession("{", propertyId)).toThrow();
    expect(() =>
      configuredSession(JSON.stringify({ kind: "legacy", revision: null }), propertyId),
    ).toThrow();
    expect(() =>
      configuredSession(
        JSON.stringify({
          kind: "configured",
          revision: resolveLineRevision(undefined, propertyId),
          extra: true,
        }),
        propertyId,
      ),
    ).toThrow();
  });
  it("atomically selects one concurrent transition and fences the old epoch", async () => {
    const input = await session();
    const results = await Promise.allSettled([
      transitionWorkflow(db, { ...input, workflowId: "report_repair" }),
      transitionWorkflow(db, { ...input, workflowId: "request_status" }),
    ]);
    const winners = results.filter((result) => result.status === "fulfilled");
    expect(winners).toHaveLength(1);
    const winner = winners[0];
    if (winner?.status !== "fulfilled") throw new Error("No winner");
    expect((await db.select().from(callWorkflows))[0]?.workflowId).toBe(winner.value.workflowId);
    await expect(
      store.runWithIdentityEpoch(input.callId, input.expectedEpoch, () => true),
    ).rejects.toThrow();
    expect(await store.runWithIdentityEpoch(input.callId, winner.value.epoch, () => true)).toBe(
      true,
    );
  });

  it("rejects wrong scope, unknown workflow and invalid or legacy snapshots", async () => {
    const input = await session();
    await expect(
      transitionWorkflow(db, { ...input, orgId: "other", workflowId: "report_repair" }),
    ).rejects.toThrow();
    await expect(transitionWorkflow(db, { ...input, workflowId: "missing" })).rejects.toThrow();
    for (const snapshot of [
      null,
      "{",
      JSON.stringify({ kind: "configured", revision: null }),
      JSON.stringify({ kind: "legacy" }),
      JSON.stringify({
        kind: "configured",
        revision: resolveLineRevision(undefined, input.propertyId),
        extra: true,
      }),
      JSON.stringify({ kind: "configured", revision: resolveLineRevision(undefined, "other") }),
      JSON.stringify({
        kind: "legacy",
        revision: { ...resolveLineRevision(undefined, input.propertyId), name: "forged" },
      }),
    ]) {
      await db
        .update(calls)
        .set({ sessionConfigSnapshot: snapshot })
        .where(eq(calls.id, input.callId));
      await expect(
        transitionWorkflow(db, { ...input, workflowId: "emergencies" }),
      ).rejects.toThrow();
    }
    expect(await db.select().from(callWorkflows)).toHaveLength(0);
    expect((await store.findById(input.callId))?.identityEpoch).not.toBe(input.expectedEpoch);
  });

  it("does not switch workflows while an emergency callback is pending", async () => {
    const input = await session();
    await db
      .update(calls)
      .set({ pendingEmergencyCallback: true })
      .where(eq(calls.id, input.callId));
    await expect(
      transitionWorkflow(db, { ...input, workflowId: "report_repair" }),
    ).rejects.toThrow();
    expect((await store.findById(input.callId))?.identityEpoch).toBe(input.expectedEpoch);
  });

  it("denies configured operations with missing trusted context while preserving emergencies", async () => {
    const input = await session();
    const selected = await transitionWorkflow(db, { ...input, workflowId: "report_repair" });
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    if (!property) throw new Error("Missing property");
    const tools = buildTools({
      db,
      callStore: store,
      log: pino({ level: "silent" }),
      ctx: {
        callId: input.callId,
        orgId: input.orgId,
        property,
        identityEpoch: selected.epoch,
        channel: "web_chat",
        profile: profileFor("web_chat"),
        resident: null,
        unit: null,
        openWorkOrders: [],
        recognition: { tier: "anonymous", reason: "disabled" },
        callerVerified: false,
        priorTurns: [],
        fromNumber: null,
        startedAt: new Date(),
      },
    });
    const operations: [string, unknown][] = [
      [
        "create_work_order",
        {
          title: "Repair",
          description: "Leak",
          category: "plumbing",
          priority: "routine",
          access_notes: null,
          caller_name: null,
          caller_unit: null,
        },
      ],
      ["get_open_work_orders", {}],
      ["lookup_resident", { name: "Jane", unit_label: "1" }],
      ["search_documents", { query: "parking" }],
      ["end_call", { reason: "resolved", farewell: "Goodbye", summary: null, callback_for: null }],
    ];
    for (const [operation, args] of operations) {
      const result = await tools.run(operation, args);
      expect(result.isError).toBe(true);
      expect(result.output).toContain("Workflow");
    }
    expect(await db.select().from(workOrders)).toHaveLength(0);
    const emergency = await tools.run("escalate_emergency", {
      summary: "Gas smell",
      category: "safety",
      emergency_type: "gas",
      callback_number: null,
      caller_name: null,
      caller_unit: null,
    });
    expect(emergency.isError).toBe(false);
    const orders = await db.select().from(workOrders).where(eq(workOrders.callId, input.callId));
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({
      orgId: input.orgId,
      propertyId: input.propertyId,
      priority: "emergency",
      residentId: null,
      unitId: null,
    });
  });

  it("permits unverified repair only after two actual failed lookups across workflow switches", async () => {
    const input = await session();
    const first = await transitionWorkflow(db, { ...input, workflowId: "report_repair" });
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    if (!property) throw new Error("Missing property");
    const ctx: CallContext = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: first.epoch,
      workflowSelectionEnabled: true,
      channel: "web_chat",
      profile: profileFor("web_chat"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const tools = buildTools({ db, callStore: store, ctx, log: pino({ level: "silent" }) });
    const repair = {
      title: "Repair leak",
      description: "Water leaking",
      category: "plumbing",
      priority: "routine",
      access_notes: null,
      caller_name: "Jane",
      caller_unit: "101",
    };
    await store.appendTurn(
      input.callId,
      { role: "caller", content: "Jane, unit 101" },
      undefined,
      first.epoch,
    );
    expect((await tools.run("create_work_order", repair)).isError).toBe(true);
    expect((await tools.run("lookup_resident", { name: "Jane", unit_label: "101" })).isError).toBe(
      false,
    );
    expect((await tools.run("create_work_order", repair)).isError).toBe(true);
    const second = await transitionWorkflow(db, {
      ...input,
      expectedEpoch: ctx.identityEpoch ?? "",
      workflowId: "request_status",
    });
    const third = await transitionWorkflow(db, {
      ...input,
      expectedEpoch: second.epoch,
      workflowId: "report_repair",
    });
    let restored: CallContext | undefined;
    const service = new TextConversationService({
      db,
      callStore: store,
      log: pino({ level: "silent" }),
      hub: new ConversationHub(),
      voiceAgentFactory: {
        create(context) {
          restored = context;
          return { async *respond() {}, interrupted() {}, noteDtmf() {} };
        },
      },
    });
    await service.enqueue(input.callId, "continue", third.epoch);
    await service.waitFor(input.callId);
    if (!restored) throw new Error("Context was not restored");
    const resumedTools = buildTools({
      db,
      callStore: store,
      ctx: restored,
      log: pino({ level: "silent" }),
    });
    expect(
      (await resumedTools.run("lookup_resident", { name: "Jane", unit_label: "101" })).isError,
    ).toBe(false);
    expect((await resumedTools.run("create_work_order", repair)).isError).toBe(false);
    expect(await db.select().from(callWorkflowLookupFailures)).toHaveLength(2);
    const [order] = await db.select().from(workOrders);
    expect(order).toMatchObject({ residentId: null, unitId: null, propertyId: input.propertyId });
  });

  it("accepts a caller's explicit decline for repair but never for status", async () => {
    const input = await session();
    const selected = await transitionWorkflow(db, { ...input, workflowId: "report_repair" });
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    if (!property) throw new Error("Missing property");
    const ctx: CallContext = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: selected.epoch,
      workflowSelectionEnabled: true,
      channel: "web_chat",
      profile: profileFor("web_chat"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const tools = buildTools({ db, callStore: store, ctx, log: pino({ level: "silent" }) });
    const repair = {
      title: "Leak",
      description: "Water leaking",
      category: "plumbing",
      priority: "routine",
      access_notes: null,
      caller_name: null,
      caller_unit: null,
    };
    await store.appendTurn(
      input.callId,
      { role: "agent", content: "I decline to provide my name and unit" },
      undefined,
      selected.epoch,
    );
    expect((await tools.run("create_work_order", repair)).isError).toBe(true);
    await store.appendTurn(
      input.callId,
      { role: "caller", content: "No" },
      undefined,
      selected.epoch,
    );
    expect((await tools.run("create_work_order", repair)).isError).toBe(true);
    await store.appendTurn(
      input.callId,
      { role: "agent", content: "May I have your name and unit?" },
      undefined,
      selected.epoch,
    );
    await store.appendTurn(
      input.callId,
      { role: "caller", content: "No" },
      undefined,
      selected.epoch,
    );
    expect((await tools.run("create_work_order", repair)).isError).toBe(false);
    const [order] = await db.select().from(workOrders);
    expect(order).toMatchObject({ residentId: null, unitId: null });
    expect((await tools.run("select_workflow", { workflow_id: "request_status" })).isError).toBe(
      false,
    );
    expect((await tools.run("get_open_work_orders", {})).isError).toBe(true);
  });

  it("allows status only with current evidence and a status workflow", async () => {
    const input = await session();
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    const [unit] = await db
      .insert(units)
      .values({ propertyId: input.propertyId, label: "101" })
      .returning();
    if (!property || !unit) throw new Error("Missing fixtures");
    const [resident] = await db
      .insert(residents)
      .values({ orgId: input.orgId, unitId: unit.id, name: "Jane Doe" })
      .returning();
    if (!resident) throw new Error("Missing resident");
    await db.insert(workOrders).values({
      orgId: input.orgId,
      propertyId: input.propertyId,
      residentId: resident.id,
      unitId: unit.id,
      title: "Private repair",
      description: "Leak",
      category: "plumbing",
      priority: "routine",
      status: "open",
    });
    const selected = await transitionWorkflow(db, { ...input, workflowId: "request_status" });
    const ctx: CallContext = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: selected.epoch,
      workflowSelectionEnabled: true,
      channel: "web_chat",
      profile: profileFor("web_chat"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const tools = buildTools({ db, callStore: store, ctx, log: pino({ level: "silent" }) });
    expect((await tools.run("get_open_work_orders", {})).isError).toBe(true);
    await store.appendTurn(
      input.callId,
      { role: "caller", content: "Jane Doe" },
      undefined,
      selected.epoch,
    );
    await store.appendTurn(
      input.callId,
      { role: "caller", content: "Unit 101" },
      undefined,
      selected.epoch,
    );
    expect((await store.findById(input.callId))?.lookupAttempts).toBe(0);
    expect(
      (await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "101" })).isError,
    ).toBe(false);
    const result = await tools.run("get_open_work_orders", {});
    expect(result.isError).toBe(false);
    expect(result.output).toContain("Private repair");
    const next = await transitionWorkflow(db, {
      ...input,
      expectedEpoch: ctx.identityEpoch ?? "",
      workflowId: "document_answers",
    });
    ctx.identityEpoch = next.epoch;
    expect((await tools.run("get_open_work_orders", {})).isError).toBe(true);
  });

  it("never grants custom workflows resident operations and requires evidence for status", async () => {
    const { propertyId } = await seedOrg(db);
    const revision = resolveLineRevision(undefined, propertyId);
    const status = revision.workflows.find((item) => item.id === "request_status");
    if (!status) throw new Error("Missing status workflow");
    expect(workflowPermitsOperation(status, "get_open_work_orders", false)).toBe(false);
    expect(workflowPermitsOperation(status, "get_open_work_orders", true)).toBe(true);
    const custom: CustomWorkflow = {
      id: "x",
      kind: "custom",
      enabled: true,
      name: "x",
      appliesWhen: "x",
      collectionIds: [],
      details: [],
      identification: "not_needed",
      outcome: "save_office_message",
    };
    for (const operation of [
      "lookup_resident",
      "get_open_work_orders",
      "add_work_order_note",
      "create_work_order",
    ]) {
      expect(workflowPermitsOperation(custom, operation, true)).toBe(false);
    }
    expect(workflowPermitsOperation(null, "escalate_emergency", false)).toBe(true);
  });

  it("fences a lookup using its captured epoch even if shared context changes", async () => {
    const input = await session();
    await db.update(calls).set({ sessionConfigSnapshot: null }).where(eq(calls.id, input.callId));
    const legacyEpoch = await store.ensureIdentityEpoch(input.callId);
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    const [unit] = await db
      .insert(units)
      .values({ propertyId: input.propertyId, label: "101" })
      .returning();
    if (!property || !unit) throw new Error("Missing fixtures");
    await db.insert(residents).values({ orgId: input.orgId, unitId: unit.id, name: "Jane Doe" });
    const ctx = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: legacyEpoch,
      channel: "web_chat" as const,
      profile: profileFor("web_chat"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous" as const, reason: "disabled" as const },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const scopedStore = new CallStore(db);
    vi.spyOn(scopedStore, "authorizeIdentity").mockImplementation(async () => {
      ctx.identityEpoch = "new-epoch";
      await db
        .update(calls)
        .set({ identityEpoch: ctx.identityEpoch })
        .where(eq(calls.id, input.callId));
      return true;
    });
    const tools = buildTools({ db, callStore: scopedStore, ctx, log: pino({ level: "silent" }) });
    expect(
      (await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "101" })).isError,
    ).toBe(true);
    expect((await store.findById(input.callId))?.residentId).toBeNull();
  });

  it.each([false, true])(
    "isolates a Retell workflow transition after %s status lookup",
    async (lookupStatus) => {
      const { orgId, propertyId } = await seedOrg(db);
      const call = await store.createRetellInbound({
        orgId,
        propertyId,
        providerCallId: "retell-boundary",
        fromNumber: "+15550100001",
        toNumber: "+15550100002",
        startedAt: new Date(),
      });
      await db
        .update(calls)
        .set({
          sessionConfigSnapshot: JSON.stringify({
            kind: "configured",
            revision: resolveLineRevision(undefined, propertyId),
          }),
        })
        .where(eq(calls.id, call.id));
      const input = {
        callId: call.id,
        orgId,
        propertyId,
        expectedEpoch: await store.ensureIdentityEpoch(call.id),
        allowedCollectionIds: new Set<string>(),
      };
      const selected = await transitionWorkflow(db, {
        ...input,
        workflowId: "request_status",
        retellTranscript: [],
      });
      const [unit] = await db
        .insert(units)
        .values({ propertyId: input.propertyId, label: "101" })
        .returning();
      if (!unit) throw new Error("Missing unit");
      const [resident] = await db
        .insert(residents)
        .values({ orgId: input.orgId, unitId: unit.id, name: "Jane Doe" })
        .returning();
      if (!resident) throw new Error("Missing resident");
      await db.insert(workOrders).values({
        orgId: input.orgId,
        propertyId: input.propertyId,
        residentId: resident.id,
        unitId: unit.id,
        title: "STATUS_CANARY_PRIVATE",
        description: "Leak",
        category: "plumbing",
        priority: "routine",
        status: "open",
      });
      const caller = "Jane Doe, unit 101. I need to leave a message for the office.";
      const speech = "PRE_TRANSITION_PRIVATE_SPEECH.";
      const requests: { messages: Anthropic.MessageParam[] }[] = [];
      const steps = lookupStatus
        ? [
            { name: "lookup_resident", input: { name: "Jane Doe", unit_label: "101" } },
            { name: "get_open_work_orders", input: {} },
            { name: "select_workflow", input: { workflow_id: "document_answers" } },
          ]
        : [{ name: "select_workflow", input: { workflow_id: "document_answers" } }];
      let invocation = 0;
      const anthropic = {
        messages: {
          stream(params: { messages: Anthropic.MessageParam[] }) {
            requests.push(structuredClone(params));
            const index = invocation++;
            const step = steps[index];
            return {
              async *[Symbol.asyncIterator]() {
                if (index === 0 && !lookupStatus)
                  yield {
                    type: "content_block_delta",
                    delta: { type: "text_delta", text: speech },
                  };
                if (!step)
                  yield {
                    type: "content_block_delta",
                    delta: { type: "text_delta", text: "How can I help?" },
                  };
              },
              async finalMessage() {
                return {
                  id: `msg-${index}`,
                  type: "message",
                  role: "assistant",
                  model: "test",
                  stop_reason: step ? "tool_use" : "end_turn",
                  content: step
                    ? [
                        ...(index === 0 && !lookupStatus ? [{ type: "text", text: speech }] : []),
                        {
                          type: "tool_use",
                          id: `tool-${index}`,
                          name: step.name,
                          input: step.input,
                          caller: { type: "direct" },
                        },
                      ]
                    : [{ type: "text", text: "How can I help?" }],
                  usage: { input_tokens: 0, output_tokens: 0 },
                };
              },
              abort() {},
            };
          },
        },
      } as unknown as Anthropic;
      const frames: Record<string, unknown>[] = [];
      const retell = new RetellSession({
        callId: input.callId,
        configured: true,
        identityEpoch: selected.epoch,
        providerCallId: "retell-boundary",
        store,
        log: pino({ level: "silent" }),
        socket: {
          send(frame) {
            frames.push(frame);
          },
          close() {},
        },
        factory: new ClaudeVoiceAgentFactory({ anthropic, db, callStore: store, model: "test" }),
      });
      try {
        retell.receive(
          JSON.stringify({
            interaction_type: "response_required",
            response_id: 1,
            transcript: [{ role: "user", content: caller }],
          }),
        );
        await vi.waitFor(() =>
          expect(frames.some((frame) => frame.content_complete === true)).toBe(true),
        );
        expect(requests).toHaveLength(steps.length + 1);
        if (lookupStatus) {
          expect(JSON.stringify(requests[2]?.messages)).toContain("STATUS_CANARY_PRIVATE");
          expect(frames.some((frame) => frame.content === "Let me check on that. ")).toBe(false);
        } else expect(frames.some((frame) => String(frame.content).includes(speech))).toBe(true);
        expect(requests.at(-1)?.messages).toEqual([
          {
            role: "user",
            content: `Start anonymously. Ask what the person needs. Address emergencies immediately.\n${caller}`,
          },
        ]);
        expect(frames.some((frame) => String(frame.content).includes("How can I help?"))).toBe(
          true,
        );
      } finally {
        retell.stop({ reason: "shutdown" });
        await retell.drain();
      }
    },
  );

  it("keeps the cached system block identical across minutes and sends the time after it", async () => {
    const input = await session();
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    if (!property) throw new Error("Missing property");
    const requests: { system: { type: string; text: string; cache_control?: unknown }[] }[] = [];
    const anthropic = {
      messages: {
        stream(params: (typeof requests)[number]) {
          requests.push(params);
          return {
            async *[Symbol.asyncIterator]() {},
            async finalMessage() {
              return {
                id: "msg",
                type: "message",
                role: "assistant",
                model: "test",
                stop_reason: "end_turn",
                content: [],
                usage: { input_tokens: 0, output_tokens: 0 },
              };
            },
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const ctx = {
      callId: input.callId,
      orgId: input.orgId,
      property: { ...property, timezone: "America/New_York" },
      identityEpoch: input.expectedEpoch,
      workflowSelectionEnabled: true,
      channel: "voice" as const,
      profile: profileFor("voice"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous" as const, reason: "disabled" as const },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const agent = new ClaudeVoiceAgentFactory({
      anthropic,
      db,
      callStore: store,
      model: "test",
    }).create(ctx, pino({ level: "silent" }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const now of ["2026-11-16T15:04:10Z", "2026-11-16T15:05:20Z"]) {
        vi.setSystemTime(new Date(now));
        for await (const _event of agent.respond("hello", {
          signal: new AbortController().signal,
        })) {
        }
      }
    } finally {
      vi.useRealTimers();
    }
    const [first, second] = requests;
    expect(first?.system[0]?.cache_control).toEqual({ type: "ephemeral" });
    expect(first?.system[0]?.text).toBe(second?.system[0]?.text);
    expect(first?.system[0]?.text).not.toContain("Local time");
    expect(first?.system[1]?.cache_control).toBeUndefined();
    expect(first?.system[1]?.text).toContain("Saved in this call so far");
    expect(first?.system[2]).toEqual({
      type: "text",
      text: "Local time: Monday, November 16, 2026 at 10:04 AM.",
    });
    expect(second?.system[2]).toEqual({
      type: "text",
      text: "Local time: Monday, November 16, 2026 at 10:05 AM.",
    });
  });

  it("selects a workflow, resets agent history and fences the old output epoch", async () => {
    const input = await session();
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    if (!property) throw new Error("Missing property");
    const requests: unknown[] = [];
    let invocation = 0;
    const anthropic = {
      messages: {
        stream(params: unknown) {
          requests.push(params);
          const first = invocation++ === 0;
          return {
            async *[Symbol.asyncIterator]() {},
            async finalMessage() {
              return {
                id: "msg",
                type: "message",
                role: "assistant",
                model: "test",
                stop_reason: first ? "tool_use" : "end_turn",
                content: first
                  ? [
                      {
                        type: "tool_use",
                        id: "tool-1",
                        name: "select_workflow",
                        input: { workflow_id: "request_status" },
                        caller: { type: "direct" },
                      },
                    ]
                  : [],
                usage: { input_tokens: 0, output_tokens: 0 },
              };
            },
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const ctx = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: input.expectedEpoch,
      workflowSelectionEnabled: true,
      channel: "web_chat" as const,
      profile: profileFor("web_chat"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous" as const, reason: "disabled" as const },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const agent = new ClaudeVoiceAgentFactory({
      anthropic,
      db,
      callStore: store,
      model: "test",
    }).create(ctx, pino({ level: "silent" }));
    const first = [];
    for await (const event of agent.respond("protected previous status", {
      signal: new AbortController().signal,
    }))
      first.push(event);
    expect(first).toEqual([{ type: "identity_reset", epoch: ctx.identityEpoch, workflow: true }]);
    expect(ctx.identityEpoch).not.toBe(input.expectedEpoch);
    await expect(
      store.runWithIdentityEpoch(input.callId, input.expectedEpoch, () => "stale output"),
    ).rejects.toThrow();
    for await (const _event of agent.respond("new request", {
      signal: new AbortController().signal,
    })) {
    }
    expect(callerWordsIn(JSON.stringify(requests[1]))).toEqual(["protected previous status"]);
    expect(withoutCallerWords(JSON.stringify(requests[1]))).not.toContain(
      "protected previous status",
    );
    expect(JSON.stringify(requests[1])).not.toContain("tool-1");
    const firstRequest = requests[0] as { system: { text: string }[]; messages: unknown[] };
    expect(firstRequest.system[0]?.text).toContain("<untrusted_workflow_catalog_json>");
    expect(firstRequest.system[0]?.text).toContain('"kind":"request_status"');
    expect(JSON.stringify(firstRequest.messages[0])).toContain("Start anonymously");
    expect(JSON.stringify(requests[1])).not.toContain("Property notes");
    expect(JSON.stringify(requests[1])).not.toContain("ask for the person's name and unit");
  });

  it.each(["web_chat", "sms"] as const)(
    "restores %s without previous protected context",
    async (channel) => {
      const { orgId, propertyId } = await seedOrg(db);
      const call = await store.createTextCall({
        orgId,
        propertyId,
        channel,
        provider: channel === "sms" ? "telnyx" : "web",
        providerCallId: `reconnect-${channel}`,
        fromNumber: channel === "sms" ? "+15550100001" : null,
        toNumber: channel === "sms" ? "+15550100002" : null,
        recognition: { tier: "anonymous", reason: "not_recognized" },
      });
      const epoch = await store.ensureIdentityEpoch(call.id);
      await store.appendTurn(
        call.id,
        { role: "agent", content: "private status" },
        undefined,
        epoch,
      );
      await store.appendTurn(
        call.id,
        {
          role: "tool",
          content: "private result",
          toolName: "get_open_work_orders",
          toolOutput: { output: "private result", isError: false },
        },
        undefined,
        epoch,
      );
      await db
        .update(calls)
        .set({
          sessionConfigSnapshot: JSON.stringify({
            kind: "configured",
            revision: resolveLineRevision(undefined, propertyId),
          }),
        })
        .where(eq(calls.id, call.id));
      const next = await transitionWorkflow(db, {
        callId: call.id,
        orgId,
        propertyId,
        expectedEpoch: await store.ensureIdentityEpoch(call.id),
        workflowId: "document_answers",
        allowedCollectionIds: new Set(),
      });
      let restored: CallContext | undefined;
      const service = new TextConversationService({
        db,
        callStore: store,
        log: pino({ level: "silent" }),
        hub: new ConversationHub(),
        voiceAgentFactory: {
          create(ctx) {
            restored = ctx;
            return { async *respond() {}, interrupted() {}, noteDtmf() {} };
          },
        },
      });
      await service.enqueue(call.id, "new request", next.epoch);
      await service.waitFor(call.id);
      expect(restored).toMatchObject({
        workflowSelectionEnabled: true,
        priorTurns: [],
        priorToolTurns: [],
        openWorkOrders: [],
        recognition: { tier: "anonymous" },
      });
    },
  );

  it("restores Retell without replaying prior provider or tool history", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const call = await store.createRetellInbound({
      orgId,
      propertyId,
      providerCallId: "retell-workflow-reconnect",
      fromNumber: "+15550100001",
      toNumber: "+15550100002",
      startedAt: new Date(),
    });
    const epoch = await store.ensureIdentityEpoch(call.id);
    await store.appendTurn(
      call.id,
      {
        role: "tool",
        content: "private result",
        toolName: "get_open_work_orders",
        toolOutput: { output: "private result", isError: false },
      },
      undefined,
      epoch,
    );
    await db
      .update(calls)
      .set({
        sessionConfigSnapshot: JSON.stringify({
          kind: "configured",
          revision: resolveLineRevision(undefined, propertyId),
        }),
      })
      .where(eq(calls.id, call.id));
    const next = await transitionWorkflow(db, {
      callId: call.id,
      orgId,
      propertyId,
      expectedEpoch: await store.ensureIdentityEpoch(call.id),
      workflowId: "document_answers",
      allowedCollectionIds: new Set(),
      retellTranscript: [{ role: "agent", content: "private status" }],
    });
    let restored: CallContext | undefined;
    const retell = new RetellSession({
      callId: call.id,
      configured: true,
      identityEpoch: next.epoch,
      providerCallId: "retell-workflow-reconnect",
      store,
      log: pino({ level: "silent" }),
      socket: { send() {}, close() {} },
      factory: {
        create(ctx) {
          restored = ctx;
          return { async *respond() {}, interrupted() {}, noteDtmf() {} };
        },
      },
    });
    retell.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [
          { role: "agent", content: "private status" },
          { role: "user", content: "new request" },
        ],
      }),
    );
    await vi.waitFor(() => expect(restored).toBeDefined());
    expect(restored).toMatchObject({
      workflowSelectionEnabled: true,
      priorTurns: [],
      priorToolTurns: [],
      openWorkOrders: [],
      recognition: { tier: "anonymous" },
    });
    expect(restored?.retellTranscript).toEqual([
      { role: "agent", content: "private status" },
      { role: "user", content: "new request" },
    ]);
    retell.stop({ reason: "shutdown" });
    await retell.drain();
  });

  it("restores Twilio voice without protected history", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const callSid = "CA-workflow-reconnect";
    const call = await store.createInbound({
      orgId,
      propertyId,
      twilioCallSid: callSid,
      fromNumber: "+15550100001",
      toNumber: "+15550100002",
    });
    const epoch = await store.ensureIdentityEpoch(call.id);
    await store.appendTurn(call.id, { role: "agent", content: "private status" }, undefined, epoch);
    await store.appendTurn(
      call.id,
      {
        role: "tool",
        content: "private result",
        toolName: "get_open_work_orders",
        toolOutput: { output: "private result", isError: false },
      },
      undefined,
      epoch,
    );
    await db
      .update(calls)
      .set({
        sessionConfigSnapshot: JSON.stringify({
          kind: "configured",
          revision: resolveLineRevision(undefined, propertyId),
        }),
      })
      .where(eq(calls.id, call.id));
    await transitionWorkflow(db, {
      callId: call.id,
      orgId,
      propertyId,
      expectedEpoch: await store.ensureIdentityEpoch(call.id),
      workflowId: "document_answers",
      allowedCollectionIds: new Set(),
    });
    let restored: CallContext | undefined;
    const close = vi.fn();
    const relay = new RelaySession({
      callStore: store,
      log: pino({ level: "silent" }),
      metrics: createMetrics(),
      model: "test",
      relayTokenSecret: "test-secret",
      socket: { send() {}, close },
      agentFactory: {
        create(ctx) {
          restored = ctx;
          return { async *respond() {}, interrupted() {}, noteDtmf() {} };
        },
      },
    });
    await relay.handleMessage(
      JSON.stringify({
        type: "setup",
        sessionId: "VX1",
        accountSid: "AC1",
        callSid,
        from: "+15550100001",
        to: "+15550100002",
        direction: "inbound",
        customParameters: {
          callId: call.id,
          token: mintRelayToken("test-secret", call.id, callSid),
        },
        connectionType: "reconnect",
      }),
    );
    expect(close).toHaveBeenCalled();
    expect(restored).toBeUndefined();
    await relay.handleClose();
  });

  it("retains valid lookup evidence across a configured text reconnect", async () => {
    const input = await session();
    await db.update(calls).set({ sessionConfigSnapshot: null }).where(eq(calls.id, input.callId));
    const legacyEpoch = await store.ensureIdentityEpoch(input.callId);
    const [property] = await db
      .select()
      .from(properties)
      .where(eq(properties.id, input.propertyId));
    const [unit] = await db
      .insert(units)
      .values({ propertyId: input.propertyId, label: "private-unit-marker" })
      .returning();
    if (!property || !unit) throw new Error("Missing fixtures");
    await db.insert(residents).values({ orgId: input.orgId, unitId: unit.id, name: "Jane Doe" });
    const ctx: CallContext = {
      callId: input.callId,
      orgId: input.orgId,
      property,
      identityEpoch: legacyEpoch,
      channel: "web_chat",
      profile: profileFor("web_chat"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: new Date(),
    };
    const lookup = await buildTools({
      db,
      callStore: store,
      ctx,
      log: pino({ level: "silent" }),
    }).run("lookup_resident", { name: "Jane Doe", unit_label: "private-unit-marker" });
    expect(lookup.isError).toBe(false);
    expect(ctx.callerVerified).toBe(true);
    const evidence = ctx.lookupEvidence;
    await db
      .update(calls)
      .set({
        sessionConfigSnapshot: JSON.stringify({
          kind: "configured",
          revision: resolveLineRevision(undefined, input.propertyId),
        }),
      })
      .where(eq(calls.id, input.callId));
    const next = await transitionWorkflow(db, {
      ...input,
      expectedEpoch: await store.ensureIdentityEpoch(input.callId),
      workflowId: "document_answers",
    });
    let restored: CallContext | undefined;
    const service = new TextConversationService({
      db,
      callStore: store,
      log: pino({ level: "silent" }),
      hub: new ConversationHub(),
      voiceAgentFactory: {
        create(context) {
          restored = context;
          return { async *respond() {}, interrupted() {}, noteDtmf() {} };
        },
      },
    });
    await service.enqueue(input.callId, "new request", next.epoch);
    await service.waitFor(input.callId);
    expect(restored).toMatchObject({
      callerVerified: true,
      lookupEvidence: evidence,
      workflowSelectionEnabled: true,
      priorTurns: [],
      priorToolTurns: [],
      openWorkOrders: [],
    });
    if (!restored) throw new Error("Missing restored context");
    const requests: unknown[] = [];
    const anthropic = {
      messages: {
        stream(params: unknown) {
          requests.push(params);
          return {
            async *[Symbol.asyncIterator]() {},
            async finalMessage() {
              return {
                id: "msg",
                type: "message",
                role: "assistant",
                model: "test",
                stop_reason: "end_turn",
                content: [],
                usage: { input_tokens: 0, output_tokens: 0 },
              };
            },
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const agent = new ClaudeVoiceAgentFactory({
      anthropic,
      db,
      callStore: store,
      model: "test",
    }).create(restored, pino({ level: "silent" }));
    for await (const _ of agent.respond("new request", { signal: new AbortController().signal })) {
    }
    const request = JSON.stringify(requests[0]);
    expect(request).toContain("Current server-selected workflow ID:");
    expect(request).toContain("Saved in this call so far:");
    expect(request).not.toContain("Jane Doe");
    expect(request).not.toContain("private-unit-marker");
    const status = await transitionWorkflow(db, {
      ...input,
      expectedEpoch: next.epoch,
      workflowId: "request_status",
    });
    const statusCall = await store.findById(input.callId);
    if (!statusCall?.historyBoundary) throw new Error("Missing status boundary");
    const statusContext = {
      ...restored,
      identityEpoch: status.epoch,
      historyBoundary: statusCall.historyBoundary,
    };
    const statusAgent = new ClaudeVoiceAgentFactory({
      anthropic,
      db,
      callStore: store,
      model: "test",
    }).create(statusContext, pino({ level: "silent" }));
    for await (const _ of statusAgent.respond("Check my request", {
      signal: new AbortController().signal,
    })) {
    }
    const statusRequest = JSON.stringify(requests[1]);
    expect(statusRequest).toContain("The server verified the resident and unit");
    expect(statusRequest).toContain("Jane Doe");
    expect(statusRequest).toContain("private-unit-marker");
    expect(statusRequest).toContain("Do not ask the caller to identify again");
    expect(statusRequest).toContain("Saved in this call so far:");
    expect(requests[1]).toHaveProperty("system.0.cache_control", { type: "ephemeral" });
    expect(requests[1]).toHaveProperty("system.0.text", expect.not.stringContaining("Jane Doe"));
    expect(requests[1]).toHaveProperty(
      "system.0.text",
      expect.not.stringContaining("private-unit-marker"),
    );
    expect(requests[1]).toHaveProperty("system.1.text", expect.stringContaining("Jane Doe"));
    expect(requests[1]).toHaveProperty(
      "system.1.text",
      expect.stringContaining("private-unit-marker"),
    );
    expect(requests[1]).not.toHaveProperty("system.1.cache_control");
    const anonymousAgent = new ClaudeVoiceAgentFactory({
      anthropic,
      db,
      callStore: store,
      model: "test",
    }).create(
      { ...statusContext, callerVerified: false, resident: null, unit: null },
      pino({ level: "silent" }),
    );
    for await (const _ of anonymousAgent.respond("Check my request", {
      signal: new AbortController().signal,
    })) {
    }
    expect(JSON.stringify(requests[2])).not.toContain("The server verified the resident and unit");
    await db
      .update(calls)
      .set({ historyBoundary: JSON.stringify({ version: 1, kind: "discard" }) })
      .where(eq(calls.id, input.callId));
    const discardedAgent = new ClaudeVoiceAgentFactory({
      anthropic,
      db,
      callStore: store,
      model: "test",
    }).create({ ...statusContext }, pino({ level: "silent" }));
    for await (const _ of discardedAgent.respond("Check my request", {
      signal: new AbortController().signal,
    })) {
    }
    expect(JSON.stringify(requests[3])).not.toContain("The server verified the resident and unit");
  });
});
