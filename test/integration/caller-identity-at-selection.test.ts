import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { routeOpening } from "../../src/agent/opening-router.js";
import {
  buildTools,
  confirmedCallerName,
  confirmedCallerUnit,
  statedCaller,
} from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { ClaudeVoiceAgentFactory } from "../../src/agent/voice-agent.js";
import { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import { calls, callWorkflows, properties } from "../../src/db/schema.js";
import type { LineRevision } from "../../src/lines/config.js";
import { LINE_TEMPLATES } from "../../src/lines/config.js";
import {
  type Kind,
  recordsOf,
  type Step,
  scripted,
  scriptedCall,
} from "../fixtures/scripted-calls.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const store = new CallStore(db);
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const select = (workflow_id: string, caller_name: string | null, caller_unit: string | null) => ({
  tool: "select_workflow",
  input: { workflow_id, caller_name, caller_unit },
});
const LOOKUP: Step = { tool: "lookup_resident", input: { name: "", unit_label: "" } };
const ORDER: Step = {
  tool: "create_work_order",
  input: {
    title: "Leak",
    description: "Water is leaking.",
    category: "plumbing",
    priority: "routine",
    access_notes: null,
    caller_name: null,
    caller_unit: null,
  },
};
const EMERGENCY: Step = {
  tool: "escalate_emergency",
  input: {
    summary: "Smoke and sparks",
    category: "electrical",
    emergency_type: "property",
    callback_number: null,
    caller_name: null,
    caller_unit: null,
  },
};
const OKAY: Step = { text: "Okay." };

async function run(
  kind: Kind,
  lines: readonly string[],
  steps: readonly Step[],
  seeded: readonly { name: string; unit: string }[] = [],
) {
  const call = await scriptedCall(kind, db, store, steps, seeded);
  try {
    for (const line of lines) await call.say(line);
    expect(call.used()).toBeGreaterThanOrEqual(steps.length);
  } finally {
    await call.stop();
  }
  return recordsOf(db, call.callId);
}

describe.each<Kind>(["rebuilt", "long-lived"])("known-wrong calls on the %s agent", (kind) => {
  it.each([
    ["This is Robert. I'll be in at ten thirty tomorrow, the sink is leaking."],
    ["This is Robert. I'll be in at 10:30 tomorrow, the sink is leaking."],
  ])("never records a time as the unit: %j", async (said) => {
    const records = await run(kind, [said], [select("emergencies", "Robert", null), EMERGENCY]);
    expect(records.orders).toMatchObject([{ name: "Robert", unit: null }]);
  });

  it.each([
    [["This is Robert, unit 101, water is coming from unit 204."], "Robert", "101"],
    [
      ["This is Dana calling from unit 7, my neighbor in unit 8 has water coming through."],
      "Dana",
      "7",
    ],
    [["This is Robert, unit 101.", "Did you say unit 110? My toilet leaks."], "Robert", "101"],
    [["This is Robert, unit 101.", "Not unit 110. My toilet leaks."], "Robert", "101"],
    [["This is Robert. I'm in 12, my toilet leaks."], "Robert", "12"],
    [["This is Robert. My unit is 14 and my toilet leaks."], "Robert", "14"],
    [["This is Robert, unit 101.", "No, 110. My toilet leaks."], "Robert", "110"],
  ])("records the caller's own unit: %j", async (lines, name, unit) => {
    const steps: Step[] = [
      ...lines.slice(1).map(() => ({ text: "Go on." })),
      ...(unit
        ? [select("report_repair", name, unit), LOOKUP, LOOKUP, ORDER]
        : [select("emergencies", name, unit), EMERGENCY]),
    ];
    const records = await run(kind, lines, steps);
    if (unit)
      expect(records.lookups).toEqual([
        { name, unit_label: unit },
        { name, unit_label: unit },
      ]);
    expect(records.orders).toMatchObject([{ name, unit, unverified: true }]);
  });

  it("gives an emergency main's reading, the neighbour's unit 8, when the model passed null", async () => {
    const records = await run(
      kind,
      ["This is Robert.", "My neighbor in unit 8 has a leak."],
      [{ text: "Go on." }, select("emergencies", "Robert", null), EMERGENCY],
    );
    expect(records.orders).toMatchObject([{ name: "Robert", unit: "8", unverified: true }]);
  });

  it("logs the emergency for Robert in 101, never the neighbour's unit 6, after a failed lookup", async () => {
    const records = await run(
      kind,
      [
        "This is Robert, unit 101.",
        "My neighbor in unit 6 has smoke coming from her wall.",
        "Yes, sparks.",
      ],
      [
        select("report_repair", "Robert", "101"),
        LOOKUP,
        { text: "I couldn't find you. What's going on?" },
        { text: "Is anything sparking?" },
        EMERGENCY,
      ],
      [{ name: "Robert Example", unit: "6" }],
    );
    expect(records.lookups).toEqual([{ name: "Robert", unit_label: "101" }]);
    expect(records.orders).toMatchObject([
      { priority: "emergency", name: "Robert", unit: "101", residentId: null },
    ]);
    expect(records.residentId).toBeNull();
  });
});

describe.each<Kind>(["rebuilt", "long-lived"])("the server check on the %s agent", (kind) => {
  it("drops a name and unit the caller never said, says so, and falls back to the caller's words", async () => {
    const records = await run(
      kind,
      ["This is Robert, unit 101. My toilet leaks."],
      [select("report_repair", "Roberta", "404"), LOOKUP, LOOKUP, ORDER, OKAY],
    );
    expect(records.selections).toEqual([
      {
        output:
          "Workflow selected. No name or unit kept for the caller. The name and unit given were not found in the caller's words.",
        isError: false,
        caller: { name: null, unit: null },
      },
    ]);
    expect(records.lookups).toEqual([
      { name: "Robert", unit_label: "101" },
      { name: "Robert", unit_label: "101" },
    ]);
    expect(records.orders).toMatchObject([{ name: "Robert", unit: "101" }]);
  });

  it("never counts the agent's own words", async () => {
    const records = await run(
      kind,
      ["This is Robert.", "My toilet leaks."],
      [{ text: "Robert, is that unit 404?" }, select("emergencies", "Robert", "404"), EMERGENCY],
    );
    expect(records.selections).toMatchObject([{ caller: { name: "Robert", unit: null } }]);
    expect(records.orders).toMatchObject([{ name: "Robert", unit: null }]);
  });

  it("never counts a unit that only appears inside a longer token, and falls back to the reader", async () => {
    const records = await run(
      kind,
      ["This is Robert, unit 1010. My toilet leaks."],
      [select("report_repair", "Robert", "101"), LOOKUP, LOOKUP, ORDER, OKAY],
    );
    expect(records.lookups).toEqual([
      { name: "Robert", unit_label: "1010" },
      { name: "Robert", unit_label: "1010" },
    ]);
    expect(records.selections).toMatchObject([
      {
        output:
          "Workflow selected. Caller said: name Robert. No unit kept for the caller. The unit given was not found in the caller's words.",
        caller: { name: "Robert", unit: null },
      },
    ]);
    expect(records.orders).toMatchObject([{ name: "Robert", unit: "1010" }]);
  });

  it("keeps a unit the caller spelled out in number words", async () => {
    const records = await run(
      kind,
      ["This is Robert in at one zero one. My toilet leaks."],
      [select("report_repair", "Robert", "101"), LOOKUP, LOOKUP, ORDER, OKAY],
    );
    expect(records.selections).toMatchObject([{ caller: { name: "Robert", unit: "101" } }]);
    expect(records.orders).toMatchObject([{ name: "Robert", unit: "101" }]);
  });
});

describe.each<Kind>(["rebuilt", "long-lived"])("order of what is kept on the %s agent", (kind) => {
  it("keeps a correction the model passed to a later lookup after a failed one, on later turns too", async () => {
    const records = await run(
      kind,
      ["This is Robert, unit 101. My toilet leaks.", "I meant unit 110.", "Thanks."],
      [
        select("report_repair", "Robert", "101"),
        LOOKUP,
        { text: "I couldn't find you. Which unit?" },
        { tool: "lookup_resident", input: { name: "Robert", unit_label: "110" } },
        { text: "Still not found. Anything else?" },
        ORDER,
        OKAY,
      ],
    );
    expect(records.lookups).toEqual([
      { name: "Robert", unit_label: "101" },
      { name: "Robert", unit_label: "110" },
    ]);
    expect(records.orders).toMatchObject([{ name: "Robert", unit: "110" }]);
  });

  it("lets a later selection replace an earlier one", async () => {
    const records = await run(
      kind,
      ["This is Robert, unit 101. Where is the pet policy?", "Also my toilet leaks."],
      [
        select("document_answers", "Robert", null),
        { text: "Pets are allowed." },
        select("report_repair", "Robert", "101"),
        LOOKUP,
        LOOKUP,
        ORDER,
        OKAY,
      ],
    );
    expect(records.selections).toMatchObject([
      { caller: { name: "Robert", unit: null } },
      { caller: { name: "Robert", unit: "101" } },
    ]);
    expect(records.orders).toMatchObject([{ name: "Robert", unit: "101" }]);
  });

  it("reads a unit the caller names after the selection", async () => {
    const records = await run(
      kind,
      ["This is Robert, unit 101. My toilet leaks.", "Sorry, it's unit 110."],
      [select("report_repair", "Robert", "101"), { text: "Got it." }, LOOKUP, LOOKUP, ORDER, OKAY],
    );
    expect(records.lookups).toEqual([
      { name: "Robert", unit_label: "110" },
      { name: "Robert", unit_label: "110" },
    ]);
    expect(records.orders).toMatchObject([{ name: "Robert", unit: "110" }]);
  });

  it("fills nothing once the server has verified the caller", async () => {
    const records = await run(
      kind,
      ["This is Robert, unit 101. My toilet leaks.", "Please send someone."],
      [
        select("report_repair", "Robert", "101"),
        LOOKUP,
        ...(kind === "rebuilt" ? [{ text: "Thanks, Robert." }] : []),
        ORDER,
        OKAY,
      ],
      [{ name: "Robert Example", unit: "101" }],
    );
    if (kind === "rebuilt")
      expect(records.lookups).toEqual([{ name: "Robert", unit_label: "101" }]);
    expect(records.residentId).not.toBeNull();
    expect(records.orders).toMatchObject([
      { name: null, unit: null, unverified: false, residentId: records.residentId },
    ]);
  });
});

describe("the values kept at selection", () => {
  it("are dropped with the caller's earlier words when the subject changes", async () => {
    const { orgId, propertyId, callId, epoch } = await (async () => {
      const seeded = await seedOrg(db);
      const call = await store.createRetellInbound({
        orgId: seeded.orgId,
        propertyId: seeded.propertyId,
        providerCallId: "retell-selection-reset",
        fromNumber: "+15550100001",
        toNumber: "+15550100002",
        startedAt: new Date(),
      });
      return { ...seeded, callId: call.id, epoch: await store.ensureIdentityEpoch(call.id) };
    })();
    const property = await db.query.properties.findFirst({ where: eq(properties.id, propertyId) });
    if (!property) throw new Error("Missing property");
    const ctx: CallContext = {
      callId,
      orgId,
      property,
      identityEpoch: epoch,
      channel: "voice",
      profile: profileFor("voice"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      earlierCallerTurns: ["This is Robert, unit 101."],
      statedSelection: {
        name: "Robert",
        unit: "101",
        nameDropped: false,
        unitDropped: false,
        afterCallerTurns: 1,
      },
      fromNumber: null,
      startedAt: new Date(),
    };
    const { anthropic } = scripted([{ text: "Go on." }, { text: "Go on." }]);
    const agent = new ClaudeVoiceAgentFactory({
      anthropic,
      db,
      callStore: store,
      model: "test",
    }).create(ctx, pino({ level: "silent" }));
    for await (const _ of agent.respond("I have a leak.", {
      signal: new AbortController().signal,
    })) {
    }
    expect(statedCaller(ctx)).toEqual({ name: "Robert", unit: "101" });
    ctx.subjectHistoryInvalidated = true;
    for await (const _ of agent.respond("Now it's Dana.", {
      signal: new AbortController().signal,
    })) {
    }
    expect(ctx.statedSelection).toBeUndefined();
    expect(statedCaller(ctx)).toEqual({ name: null, unit: null });
  });

  it("are confirmed only against whole caller words", () => {
    const turns = ["Hi, I'm Morgan Ellis-Hart, unit 4B. Call me at five five five, two one two."];
    expect(confirmedCallerName(turns, "morgan ellis-hart")).toBe("morgan ellis-hart");
    expect(confirmedCallerName(turns, "Morgan Ell")).toBeNull();
    expect(confirmedCallerName(turns, "Morgan Ellis Hart Smith")).toBeNull();
    expect(confirmedCallerUnit(turns, "4b")).toBe("4b");
    expect(confirmedCallerUnit(turns, "4")).toBeNull();
    expect(confirmedCallerUnit(turns, "212")).toBe("212");
    expect(confirmedCallerUnit(["in at 10:30"], "10")).toBeNull();
    expect(confirmedCallerUnit(["unit #12."], "12")).toBe("12");
  });
});

describe("the opening router", () => {
  it("passes the caller's own name and unit, which the server checks and stores like a selection", async () => {
    const provider = {
      name: "anthropic",
      async create() {
        return {
          id: "route-1",
          type: "message",
          role: "assistant",
          model: "test",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "route-use",
              name: "route",
              input: { workflow: "report_repair", caller_name: "Robert", caller_unit: "204" },
            },
          ],
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
    } as unknown as Parameters<typeof routeOpening>[0]["provider"];
    const seeded = await seedOrg(db);
    const call = await store.createRetellInbound({
      orgId: seeded.orgId,
      propertyId: seeded.propertyId,
      providerCallId: "retell-router-identity",
      fromNumber: "+18435550101",
      toNumber: "+18435550102",
      startedAt: new Date(),
    });
    const [row] = await db.select().from(calls).where(eq(calls.id, call.id));
    const snapshot = JSON.parse(row?.sessionConfigSnapshot ?? "{}") as {
      revision: LineRevision;
    };
    await db
      .update(calls)
      .set({ sessionConfigSnapshot: JSON.stringify({ ...snapshot, kind: "configured" }) })
      .where(eq(calls.id, call.id));
    const said = "This is Robert, unit 101. Water is coming from upstairs.";
    const routed = await routeOpening({
      provider,
      revision: snapshot.revision,
      assistantLastSaid: "How can I help?",
      callerSaid: said,
      signal: new AbortController().signal,
      clock: { receivedAt: performance.now(), log: pino({ level: "silent" }) },
    });
    expect(routed).toEqual({
      kind: "workflow",
      workflowId: "report_repair",
      callerName: "Robert",
      callerUnit: "204",
    });
    if (routed.kind !== "workflow") throw new Error("not routed");
    await store.commitRoutedOpening({
      callId: call.id,
      orgId: seeded.orgId,
      propertyId: seeded.propertyId,
      epoch: await store.ensureIdentityEpoch(call.id),
      workflowId: routed.workflowId,
      transcript: [
        { role: "agent", content: "How can I help?" },
        { role: "user", content: said },
      ],
      callerName: routed.callerName ?? null,
      callerUnit: routed.callerUnit ?? null,
    });
    const records = await recordsOf(db, call.id);
    expect(records.selections).toEqual([
      {
        output:
          "Workflow selected. Caller said: name Robert. No unit kept for the caller. The unit given was not found in the caller's words.",
        isError: false,
        caller: { name: "Robert", unit: null },
      },
    ]);
  });
});

describe("select_workflow's strict schema", () => {
  it.each(LINE_TEMPLATES.map((template) => template.id))(
    "keeps every %s workflow within the strict union limit, strict wherever the limit allows",
    async (templateId) => {
      const template = LINE_TEMPLATES.find((item) => item.id === templateId);
      if (!template) throw new Error("Missing template");
      for (const workflow of template.workflows.filter((item) => item.enabled)) {
        await truncateAll(db);
        const seeded = await seedOrg(db);
        const call = await store.createRetellInbound({
          orgId: seeded.orgId,
          propertyId: seeded.propertyId,
          providerCallId: `retell-strict-${workflow.id}`,
          fromNumber: "+18435550101",
          toNumber: "+18435550102",
          startedAt: new Date(),
        });
        const [row] = await db.select().from(calls).where(eq(calls.id, call.id));
        const snapshot = JSON.parse(row?.sessionConfigSnapshot ?? "{}") as {
          revision: Record<string, unknown>;
        };
        await db
          .update(calls)
          .set({
            sessionConfigSnapshot: JSON.stringify({
              kind: "configured",
              revision: {
                ...snapshot.revision,
                template: { id: template.id, version: template.version },
                workflows: template.workflows,
              },
            }),
          })
          .where(eq(calls.id, call.id));
        await db.insert(callWorkflows).values({ callId: call.id, workflowId: workflow.id });
        const epoch = await store.ensureIdentityEpoch(call.id);
        const property = await db.query.properties.findFirst({
          where: eq(properties.id, seeded.propertyId),
        });
        if (!property) throw new Error("Missing property");
        const ctx: CallContext = {
          callId: call.id,
          orgId: seeded.orgId,
          property,
          provider: "retell",
          identityEpoch: epoch,
          workflowSelectionEnabled: true,
          channel: "voice",
          profile: profileFor("voice"),
          resident: null,
          unit: null,
          openWorkOrders: [],
          recognition: { tier: "anonymous", reason: "disabled" },
          callerVerified: false,
          priorTurns: [],
          fromNumber: null,
          startedAt: new Date(),
        };
        const { definitions } = await buildTools({
          db,
          callStore: store,
          ctx,
          log: pino({ level: "silent" }),
        }).configuredDefinitions(epoch);
        let unions = 0;
        const visit = (value: unknown): void => {
          if (Array.isArray(value)) value.forEach(visit);
          else if (value && typeof value === "object") {
            const node = value as Record<string, unknown>;
            if (Array.isArray(node.type) || node.anyOf) unions++;
            Object.values(node).forEach(visit);
          }
        };
        for (const definition of definitions) if (definition.strict) visit(definition.input_schema);
        expect(unions, workflow.id).toBeLessThanOrEqual(16);
        const selection = definitions.find((definition) => definition.name === "select_workflow");
        expect(selection?.input_schema.required).toEqual([
          "workflow_id",
          "caller_name",
          "caller_unit",
        ]);
        if (workflow.kind === "builtin" && workflow.builtinId === "report_repair")
          expect(selection?.strict).toBe(true);
      }
    },
  );
});
