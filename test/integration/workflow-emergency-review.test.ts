import type Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configuredSystemPrompt } from "../../src/agent/prompts.js";
import { buildTools } from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { ClaudeVoiceAgentFactory } from "../../src/agent/voice-agent.js";
import { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import {
  calls,
  callWorkflows,
  documents,
  properties,
  residents,
  units,
  workOrders,
} from "../../src/db/schema.js";
import { resolveLineRevision } from "../../src/lines/config.js";
import { transitionWorkflow } from "../../src/lines/workflow-state.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const store = new CallStore(db);
const log = pino({ level: "silent" });
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const emergency = (emergency_type: "gas" | "property") => ({
  summary: "Emergency reported",
  category: "safety",
  emergency_type,
  callback_number: null,
  caller_name: null,
  caller_unit: null,
});

async function setup(collection = false) {
  const { orgId, propertyId } = await seedOrg(db);
  const call = await store.createTextCall({
    orgId,
    propertyId,
    provider: "web",
    providerCallId: "emergency-review",
    channel: "web_chat",
    fromNumber: null,
    toNumber: null,
  });
  const revision = resolveLineRevision(undefined, propertyId);
  const workflow = revision.workflows[0];
  if (!workflow) throw new Error("Missing workflow");
  if (collection) workflow.collectionIds = ["private-collection"];
  await db
    .update(calls)
    .set({ sessionConfigSnapshot: JSON.stringify({ kind: "configured", revision }) })
    .where(eq(calls.id, call.id));
  const identityEpoch = await store.ensureIdentityEpoch(call.id);
  const [property] = await db.select().from(properties).where(eq(properties.id, propertyId));
  if (!property) throw new Error("Missing property");
  const ctx: CallContext = {
    callId: call.id,
    orgId,
    property,
    identityEpoch,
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
  return { ctx, call };
}

describe("workflow emergency precedence", () => {
  it.each(["gas", "property"] as const)(
    "prioritizes %s escalation over document search in one batch",
    async (kind) => {
      const { ctx } = await setup();
      const selected = await transitionWorkflow(db, {
        callId: ctx.callId,
        orgId: ctx.orgId,
        propertyId: ctx.property.id,
        expectedEpoch: ctx.identityEpoch as string,
        workflowId: "document_answers",
        allowedCollectionIds: new Set(),
      });
      ctx.identityEpoch = selected.epoch;
      const shared = {
        orgId: ctx.orgId,
        propertyId: null,
        title: "Shared",
        content: "Shared",
        isPublic: true,
      };
      await db.insert(documents).values(shared);
      let count = 0;
      const anthropic = {
        messages: {
          stream() {
            const first = count++ === 0;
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
                          id: "search",
                          name: "search_documents",
                          input: { query: "shared" },
                          caller: { type: "direct" },
                        },
                        {
                          type: "tool_use",
                          id: "emergency",
                          name: "escalate_emergency",
                          input: emergency(kind),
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
      const executed: string[] = [];
      const agent = new ClaudeVoiceAgentFactory({
        anthropic,
        db,
        callStore: store,
        model: "test",
      }).create(ctx, log);
      for await (const _ of agent.respond("Emergency", {
        signal: new AbortController().signal,
        onToolExecution: (name) => executed.push(name),
      })) {
      }
      expect(executed[0]).toBe("escalate_emergency");
    },
  );
  it("allows workflow transitions when selected documents become unavailable", async () => {
    const { ctx, call } = await setup();
    const other = await seedOrg(db, { phoneNumber: null });
    const [publicDoc, privateDoc, foreignDoc] = await db
      .insert(documents)
      .values([
        {
          orgId: ctx.orgId,
          propertyId: ctx.property.id,
          title: "Public",
          content: "Public",
          isPublic: true,
        },
        {
          orgId: ctx.orgId,
          propertyId: ctx.property.id,
          title: "Private",
          content: "Private",
          isPublic: false,
        },
        {
          orgId: other.orgId,
          propertyId: other.propertyId,
          title: "Foreign",
          content: "Foreign",
          isPublic: true,
        },
      ])
      .returning();
    if (!publicDoc || !privateDoc || !foreignDoc) throw new Error("Missing documents");
    const revision = resolveLineRevision(undefined, ctx.property.id);
    const workflow = revision.workflows.find((item) => item.id === "document_answers");
    if (!workflow) throw new Error("Missing workflow");
    const select = async (id: string) => {
      workflow.collectionIds = [id];
      await db
        .update(calls)
        .set({ sessionConfigSnapshot: JSON.stringify({ kind: "configured", revision }) })
        .where(eq(calls.id, call.id));
      const current = await store.findById(call.id);
      return transitionWorkflow(db, {
        callId: call.id,
        orgId: ctx.orgId,
        propertyId: ctx.property.id,
        expectedEpoch: current?.identityEpoch ?? "",
        workflowId: workflow.id,
        allowedCollectionIds: new Set([id]),
      });
    };
    await expect(select(publicDoc.id)).resolves.toMatchObject({ workflowId: workflow.id });
    await expect(select(privateDoc.id)).resolves.toMatchObject({ workflowId: workflow.id });
    await expect(select(foreignDoc.id)).resolves.toMatchObject({ workflowId: workflow.id });
    await db.update(documents).set({ isPublic: false }).where(eq(documents.id, publicDoc.id));
    await expect(select(publicDoc.id)).resolves.toMatchObject({ workflowId: workflow.id });
  });

  it.each(["gas", "property"] as const)(
    "handles %s before selection in the same model batch",
    async (kind) => {
      const { ctx, call } = await setup();
      let count = 0;
      const anthropic = {
        messages: {
          stream() {
            const first = count++ === 0;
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
                          id: "select",
                          name: "select_workflow",
                          input: { workflow_id: "report_repair" },
                          caller: { type: "direct" },
                        },
                        {
                          type: "tool_use",
                          id: "emergency",
                          name: "escalate_emergency",
                          input: emergency(kind),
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
      const agent = new ClaudeVoiceAgentFactory({
        anthropic,
        db,
        callStore: store,
        model: "test",
      }).create(ctx, log);
      const events = [];
      for await (const event of agent.respond("Emergency", {
        signal: new AbortController().signal,
      }))
        events.push(event);
      expect(events.some((event) => event.type === "identity_reset")).toBe(false);
      expect(
        await db.select().from(callWorkflows).where(eq(callWorkflows.callId, call.id)),
      ).toHaveLength(0);
      expect(await db.select().from(workOrders).where(eq(workOrders.callId, call.id))).toHaveLength(
        1,
      );
      expect((await store.findById(call.id))?.handoffReason).toBe("emergency");
      if (kind === "gas")
        expect(
          events.some((event) => event.type === "end_call" && event.reason === "emergency"),
        ).toBe(true);
      else expect((await store.findById(call.id))?.pendingEmergencyCallback).toBe(true);
    },
  );

  it("escalates with collection IDs while selection works and document retrieval stays disabled", async () => {
    const { ctx, call } = await setup(true);
    const tools = buildTools({ db, callStore: store, ctx, log });
    expect((await tools.run("select_workflow", { workflow_id: "document_answers" })).isError).toBe(
      false,
    );
    expect((await tools.run("search_documents", { query: "private" })).output).toBe(
      "No matching documents.",
    );
    expect((await tools.run("escalate_emergency", emergency("gas"))).isError).toBe(false);
    expect((await store.findById(call.id))?.handoffReason).toBe("emergency");
    expect(await db.select().from(workOrders).where(eq(workOrders.callId, call.id))).toHaveLength(
      1,
    );
  });

  it("links an emergency to the stated resident before any workflow is selected", async () => {
    const { ctx, call } = await setup();
    const [unit] = await db
      .insert(units)
      .values({ propertyId: ctx.property.id, label: "3C" })
      .returning();
    if (!unit) throw new Error("Missing unit");
    const [sam] = await db
      .insert(residents)
      .values({ orgId: ctx.orgId, unitId: unit.id, name: "Sam Okafor", phone: "+15550100301" })
      .returning();
    await store.appendTurn(call.id, {
      role: "caller",
      content: "Hey. Uh, this is Sam, unit three C.",
    });
    const tools = buildTools({ db, callStore: store, ctx, log });
    expect(
      (await tools.run("lookup_resident", { name: "Sam", unit_label: "3C" })).output,
    ).toContain("Workflow operation unavailable");
    const result = await tools.run("escalate_emergency", {
      ...emergency("property"),
      caller_name: "Sam",
      caller_unit: "3C",
    });
    expect(result.isError).toBe(false);
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order).toMatchObject({ unitId: unit.id, residentId: sam?.id, priority: "emergency" });
    expect(order?.description).not.toContain("Identity unverified");
    expect((await store.findById(call.id))?.lookupAttempts).toBe(1);
  });

  it("carries the name and unit said before a workflow switch when the model passes none", async () => {
    const { ctx, call } = await setup();
    const [unit] = await db
      .insert(units)
      .values({ propertyId: ctx.property.id, label: "101" })
      .returning();
    if (!unit) throw new Error("Missing unit");
    const [robert] = await db
      .insert(residents)
      .values({ orgId: ctx.orgId, unitId: unit.id, name: "Robert Hale", phone: "+15550100101" })
      .returning();
    await store.appendTurn(call.id, {
      role: "caller",
      content: "Hey. Uh, this is Robert, unit one zero one.",
    });
    await store.appendTurn(call.id, { role: "caller", content: "Yeah. Electrical issue." });
    ctx.provider = "retell";
    ctx.channel = "voice";
    ctx.profile = profileFor("voice");
    ctx.retellTranscript = [
      { role: "user", content: "Hey. Uh, this is Robert, unit one zero one." },
      { role: "agent", content: "Hi Robert. What can I help you with?" },
      { role: "user", content: "Yeah. Electrical issue." },
    ];
    const tools = buildTools({ db, callStore: store, ctx, log });
    expect((await tools.run("select_workflow", { workflow_id: "report_repair" })).isError).toBe(
      false,
    );
    await store.appendTurn(call.id, { role: "caller", content: "Yes. All three." });
    const epoch = ctx.identityEpoch;
    const result = await tools.run("escalate_emergency", emergency("property"));
    expect(ctx.identityEpoch).toBe(epoch);
    expect(result.isError).toBe(false);
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order).toMatchObject({ unitId: unit.id, residentId: robert?.id, priority: "emergency" });
    expect(order?.description).toContain("Identity verified from the caller-stated name and unit.");
    expect((await store.findById(call.id))?.lookupAttempts).toBe(1);
  });

  it("leaves the order unverified rather than switch the subject after a text workflow switch", async () => {
    const { ctx, call } = await setup();
    const [unit] = await db
      .insert(units)
      .values({ propertyId: ctx.property.id, label: "101" })
      .returning();
    if (!unit) throw new Error("Missing unit");
    await db
      .insert(residents)
      .values({ orgId: ctx.orgId, unitId: unit.id, name: "Robert Hale", phone: "+15550100101" });
    await store.appendTurn(call.id, {
      role: "caller",
      content: "Hey. Uh, this is Robert, unit one zero one.",
    });
    const tools = buildTools({ db, callStore: store, ctx, log });
    await tools.run("select_workflow", { workflow_id: "report_repair" });
    const epoch = ctx.identityEpoch;
    const result = await tools.run("escalate_emergency", emergency("property"));
    expect(result.isError).toBe(false);
    expect(ctx.identityEpoch).toBe(epoch);
    expect(ctx.subjectHistoryInvalidated).not.toBe(true);
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order?.unitId).toBeNull();
    expect(order?.description).toContain("Unverified caller-stated name: Robert");
    expect((await store.findById(call.id))?.lookupAttempts).toBe(0);
  });

  it("records a name and unit said earlier, marked unverified, when no resident matches", async () => {
    const { ctx, call } = await setup();
    await store.appendTurn(call.id, {
      role: "caller",
      content: "Hey. Uh, this is Robert, unit one zero one.",
    });
    const tools = buildTools({ db, callStore: store, ctx, log });
    await tools.run("escalate_emergency", emergency("gas"));
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order?.unitId).toBeNull();
    expect(order?.description).toContain("Identity unverified.");
    expect(order?.description).toContain("Unverified caller-stated name: Robert");
    expect(order?.description).toContain("Unverified caller-stated unit: 101");
    expect((await store.findById(call.id))?.lookupAttempts).toBe(0);
  });

  it("does not link an emergency to a resident the caller never named in the call", async () => {
    const { ctx, call } = await setup();
    const [unit] = await db
      .insert(units)
      .values({ propertyId: ctx.property.id, label: "3C" })
      .returning();
    if (!unit) throw new Error("Missing unit");
    await db
      .insert(residents)
      .values({ orgId: ctx.orgId, unitId: unit.id, name: "Sam Okafor", phone: "+15550100301" });
    await store.appendTurn(call.id, { role: "caller", content: "The outlet is sparking." });
    const tools = buildTools({ db, callStore: store, ctx, log });
    await tools.run("escalate_emergency", {
      ...emergency("property"),
      caller_name: "Sam",
      caller_unit: "3C",
    });
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order).toMatchObject({ unitId: null, residentId: null, priority: "emergency" });
    expect(order?.description).toContain("Identity unverified.");
  });

  it("rejects a configured snapshot for another property even during an emergency", async () => {
    const { ctx, call } = await setup(true);
    const revision = resolveLineRevision(undefined, "another-property");
    await db
      .update(calls)
      .set({ sessionConfigSnapshot: JSON.stringify({ kind: "configured", revision }) })
      .where(eq(calls.id, call.id));
    const result = await buildTools({ db, callStore: store, ctx, log }).run(
      "escalate_emergency",
      emergency("gas"),
    );
    expect(result.isError).toBe(true);
    expect(await db.select().from(workOrders).where(eq(workOrders.callId, call.id))).toHaveLength(
      0,
    );
  });
});

describe("configured model tool visibility", () => {
  it.each(["report_repair", "emergencies"])(
    "keeps %s prompt and tools unchanged after sharing company knowledge",
    async (workflowId) => {
      const { ctx } = await setup();
      const selected = await transitionWorkflow(db, {
        callId: ctx.callId,
        orgId: ctx.orgId,
        propertyId: ctx.property.id,
        expectedEpoch: ctx.identityEpoch as string,
        workflowId,
        allowedCollectionIds: new Set(),
      });
      const tools = buildTools({ db, callStore: store, ctx, log });
      const before = await tools.configuredDefinitions(selected.epoch);
      const prompt = configuredSystemPrompt(before.snapshot, ctx.property.id, workflowId);
      await db.insert(documents).values({
        orgId: ctx.orgId,
        propertyId: null,
        title: "Shared",
        content: "Shared",
        isPublic: true,
      });
      const after = await tools.configuredDefinitions(selected.epoch);
      expect(JSON.stringify(after.definitions)).toBe(JSON.stringify(before.definitions));
      expect(configuredSystemPrompt(after.snapshot, ctx.property.id, workflowId)).toEqual(prompt);
      expect(after.definitions.some((tool) => tool.name === "search_documents")).toBe(false);
    },
  );
  it("does not advertise disabled built-ins or unavailable custom outcomes", async () => {
    const { ctx } = await setup();
    const revision = resolveLineRevision(undefined, ctx.property.id);
    const repair = revision.workflows.find((workflow) => workflow.id === "report_repair");
    if (!repair) throw new Error("Missing workflow");
    repair.enabled = false;
    revision.workflows.push({
      id: "custom",
      kind: "custom",
      enabled: true,
      name: "Message",
      appliesWhen: "Office message",
      collectionIds: [],
      details: [],
      identification: "required",
      outcome: "save_office_message",
    });
    await db
      .update(calls)
      .set({ sessionConfigSnapshot: JSON.stringify({ kind: "configured", revision }) })
      .where(eq(calls.id, ctx.callId));
    ctx.identityEpoch = (await store.findById(ctx.callId))?.identityEpoch ?? undefined;
    const selected = await transitionWorkflow(db, {
      callId: ctx.callId,
      orgId: ctx.orgId,
      propertyId: ctx.property.id,
      expectedEpoch: ctx.identityEpoch as string,
      workflowId: "custom",
      allowedCollectionIds: new Set(),
    });
    const tools = buildTools({ db, callStore: store, ctx, log });
    const { definitions } = await tools.configuredDefinitions(selected.epoch);
    expect(definitions.map((definition) => definition.name)).toEqual([
      "get_property_facts",
      "search_documents",
      "lookup_resident",
      "escalate_emergency",
      "end_call",
      "save_custom_message",
      "select_workflow",
    ]);
    await db
      .update(callWorkflows)
      .set({ workflowId: "report_repair" })
      .where(eq(callWorkflows.callId, ctx.callId));
    await expect(tools.configuredDefinitions(selected.epoch)).rejects.toThrow(
      "Workflow context unavailable",
    );
  });

  it.each([
    [null, ["get_property_facts", "escalate_emergency", "end_call", "select_workflow"]],
    [
      "report_repair",
      [
        "get_property_facts",
        "lookup_resident",
        "reject_caller_recognition",
        "create_work_order",
        "escalate_emergency",
        "end_call",
        "select_workflow",
      ],
    ],
    [
      "request_status",
      [
        "get_property_facts",
        "lookup_resident",
        "reject_caller_recognition",
        "get_open_work_orders",
        "add_work_order_note",
        "escalate_emergency",
        "end_call",
        "select_workflow",
      ],
    ],
    [
      "document_answers",
      [
        "get_property_facts",
        "search_documents",
        "escalate_emergency",
        "end_call",
        "select_workflow",
      ],
    ],
  ] as const)("advertises only permitted tools for %s", async (workflowId, expected) => {
    const { ctx } = await setup();
    if (workflowId) {
      const selected = await transitionWorkflow(db, {
        callId: ctx.callId,
        orgId: ctx.orgId,
        propertyId: ctx.property.id,
        expectedEpoch: ctx.identityEpoch as string,
        workflowId,
        allowedCollectionIds: new Set(),
      });
      ctx.identityEpoch = selected.epoch;
    }
    const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
    const anthropic = {
      messages: {
        stream(params: Anthropic.MessageCreateParamsNonStreaming) {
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
    }).create(ctx, log);
    for await (const _ of agent.respond("hello", { signal: new AbortController().signal })) {
    }
    expect(requests).toHaveLength(1);
    expect(requests[0]?.tools?.map((tool) => ("name" in tool ? tool.name : ""))).toEqual(expected);
  });

  it("does not open a stream when a transition wins after definitions are captured", async () => {
    const { ctx } = await setup();
    const stream = vi.fn();
    const anthropic = { messages: { stream } } as unknown as Anthropic;
    const guarded = store.runWithIdentityEpoch.bind(store);
    const spy = vi
      .spyOn(store, "runWithIdentityEpoch")
      .mockImplementationOnce(async (callId, epoch, fn, snapshot) => {
        await transitionWorkflow(db, {
          callId,
          orgId: ctx.orgId,
          propertyId: ctx.property.id,
          expectedEpoch: epoch,
          workflowId: "report_repair",
          allowedCollectionIds: new Set(),
        });
        return guarded(callId, epoch, fn, snapshot);
      });
    try {
      const agent = new ClaudeVoiceAgentFactory({
        anthropic,
        db,
        callStore: store,
        model: "test",
      }).create(ctx, log);
      await expect(async () => {
        for await (const _ of agent.respond("hello", { signal: new AbortController().signal })) {
        }
      }).rejects.toThrow("Identity epoch mismatch");
      expect(stream).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
