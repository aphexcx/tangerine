import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { routeOpening } from "../../src/agent/opening-router.js";
import {
  confirmedCallerUnit,
  statedIdentityInTurns,
  withStatedName,
} from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { CallStore } from "../../src/calls/store.js";
import { calls, callTurns, callWorkflows } from "../../src/db/schema.js";
import type { LineRevision } from "../../src/lines/config.js";
import {
  type Kind,
  recordsOf,
  type ScriptedRequest,
  type Step,
  scriptedCall,
} from "../fixtures/scripted-calls.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const store = new CallStore(db);
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const NULLS = { caller_name: null, caller_unit: null };
const SHAPES: [string, Record<string, unknown>][] = [
  ["nulls", NULLS],
  ["a numeric unit", { caller_name: null, caller_unit: 101 }],
  ["a numeric name", { caller_name: 42, caller_unit: null }],
  ["an extra key", { ...NULLS, extra: "ignored" }],
  ["both omitted", {}],
  ["an object as unit", { caller_name: null, caller_unit: { unit: "101" } }],
];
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
  template?: string,
) {
  const call = await scriptedCall(kind, db, store, steps, seeded, template);
  try {
    for (const line of lines) await call.say(line);
    expect(call.used()).toBeGreaterThanOrEqual(steps.length);
  } finally {
    await call.stop();
  }
  const [selected] = await db
    .select()
    .from(callWorkflows)
    .where(eq(callWorkflows.callId, call.callId));
  const [row] = await db.select().from(calls).where(eq(calls.id, call.callId));
  const summary = String(row?.handoffData?.summary ?? "");
  const stated = (field: "name" | "unit") =>
    new RegExp(`Unverified caller-stated ${field}: ([^\\n(]+?)(?: \\(|\\n|$)`).exec(summary)?.[1] ??
    null;
  const turns = await db.select().from(callTurns).where(eq(callTurns.callId, call.callId));
  return {
    ...(await recordsOf(db, call.callId)),
    outputs: (tool: string) =>
      turns.filter((turn) => turn.toolName === tool).map((turn) => turn.content),
    workflowId: selected?.workflowId ?? null,
    handoff: { name: stated("name"), unit: stated("unit") },
    requests: call.requests,
    callId: call.callId,
  };
}

function selectDefinition(request: ScriptedRequest | undefined) {
  return (request as { tools?: { name: string; strict?: boolean }[] } | undefined)?.tools?.find(
    (tool) => tool.name === "select_workflow",
  );
}

describe.each<Kind>(["rebuilt", "long-lived"])(
  "select_workflow arguments of any type on the %s agent",
  (kind) => {
    it.each([
      ["inquiry", false],
      ["tours", false],
      ["report_repair", true],
    ] as const)("never fail or change the selection of %s", async (workflowId, strict) => {
      for (const [, shape] of SHAPES) {
        await truncateAll(db);
        const records = await run(
          kind,
          ["This is Robert, unit 101. I have a question."],
          [{ tool: "select_workflow", input: { workflow_id: workflowId, ...shape } }, OKAY],
          [],
          "front_desk",
        );
        expect(records.workflowId).toBe(workflowId);
        expect(records.selections).toHaveLength(1);
        expect(records.selections[0]).toMatchObject({ isError: false });
        expect(String((records.selections[0] as { output?: unknown })?.output)).toMatch(
          /^Workflow selected\./,
        );
        expect(selectDefinition(records.requests[1])?.strict ?? false).toBe(strict);
        if (shape === SHAPES[1]?.[1])
          expect(records.selections[0]).toMatchObject({ caller: { name: null, unit: "101" } });
        if (shape === SHAPES[2]?.[1] || shape === SHAPES[5]?.[1])
          expect(records.selections[0]).toMatchObject({ caller: { name: null, unit: null } });
      }
    });

    it("refuses a selection that is invalid for reasons other than the two arguments, as before", async () => {
      const records = await run(
        kind,
        ["This is Robert, unit 101. My toilet leaks."],
        [{ tool: "select_workflow", input: { workflow_id: "", caller_unit: 101 } }, OKAY],
      );
      expect(records.workflowId).toBeNull();
    });
  },
);

describe("the opening router's caller arguments of any type", () => {
  async function routed(input: Record<string, unknown>) {
    await truncateAll(db);
    const provider = {
      name: "anthropic",
      async create() {
        return {
          id: "route-1",
          type: "message",
          role: "assistant",
          model: "test",
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "route-use", name: "route", input }],
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
    } as unknown as Parameters<typeof routeOpening>[0]["provider"];
    const seeded = await seedOrg(db);
    const call = await store.createRetellInbound({
      orgId: seeded.orgId,
      propertyId: seeded.propertyId,
      providerCallId: `retell-router-shape-${Math.random()}`,
      fromNumber: "+18435550101",
      toNumber: "+18435550102",
      startedAt: new Date(),
    });
    const [row] = await db.select().from(calls).where(eq(calls.id, call.id));
    const snapshot = JSON.parse(row?.sessionConfigSnapshot ?? "{}") as { revision: LineRevision };
    await db
      .update(calls)
      .set({ sessionConfigSnapshot: JSON.stringify({ ...snapshot, kind: "configured" }) })
      .where(eq(calls.id, call.id));
    const said = "This is Robert, unit 101. Water is coming from upstairs.";
    const route = await routeOpening({
      provider,
      revision: snapshot.revision,
      assistantLastSaid: "How can I help?",
      callerSaid: said,
      signal: new AbortController().signal,
      clock: { receivedAt: performance.now(), log: pino({ level: "silent" }) },
    });
    if (route.kind !== "workflow") return { route, selections: [] };
    await store.commitRoutedOpening({
      callId: call.id,
      orgId: seeded.orgId,
      propertyId: seeded.propertyId,
      epoch: await store.ensureIdentityEpoch(call.id),
      workflowId: route.workflowId,
      transcript: [
        { role: "agent", content: "How can I help?" },
        { role: "user", content: said },
      ],
      ...(route.callerName !== undefined ? { callerName: route.callerName } : {}),
      ...(route.callerUnit !== undefined ? { callerUnit: route.callerUnit } : {}),
    });
    return { route, selections: (await recordsOf(db, call.id)).selections };
  }

  it.each(SHAPES)("routes as main does with %s", async (_, shape) => {
    const { route, selections } = await routed({ workflow: "report_repair", ...shape });
    expect(route).toMatchObject({ kind: "workflow", workflowId: "report_repair" });
    if (shape === SHAPES[1]?.[1]) {
      expect(route).toMatchObject({ callerName: null, callerUnit: "101" });
      expect(selections).toMatchObject([{ caller: { name: null, unit: "101" } }]);
    }
    if (shape === SHAPES[4]?.[1]) {
      expect(route).not.toHaveProperty("callerName");
      expect(selections).toEqual([]);
    }
    if (shape === SHAPES[2]?.[1] || shape === SHAPES[5]?.[1])
      expect(route).toMatchObject({ callerName: null, callerUnit: null });
  });

  it("still routes none and refuses a workflow outside the catalog", async () => {
    expect((await routed({ workflow: "none", caller_unit: 101 })).route).toEqual({ kind: "none" });
    expect((await routed({ workflow: "nope", ...NULLS })).route).toEqual({
      kind: "error",
      reason: "wrong_shape",
    });
  });
});

describe.each<Kind>(["rebuilt", "long-lived"])(
  "an emergency after a null selection on the %s agent",
  (kind) => {
    it.each([
      [["This is Robert, unit 101.", "There is smoke coming from the outlet."], "Robert", "101"],
      [["My name is Priya Shah.", "Sparks are coming from the panel."], "Priya Shah", null],
      [["I'm in unit 12.", "I smell gas."], null, "12"],
      [["This is Robert.", "My neighbor in unit 8 has a leak."], "Robert", "8"],
    ])("holds what main holds in the record and the handoff: %j", async (lines, name, unit) => {
      const records = await run(kind, lines, [
        ...lines.slice(1).map(() => ({ text: "Go on." })),
        { tool: "select_workflow", input: { workflow_id: "emergencies", ...NULLS } },
        EMERGENCY,
      ]);
      expect(records.orders).toMatchObject([{ priority: "emergency", name, unit }]);
      expect(records.handoff).toEqual({ name, unit });
    });

    it("keeps the order: a unit said after the selection wins over the earlier words", async () => {
      const records = await run(
        kind,
        ["This is Robert, unit 101. There's smoke.", "I'm actually in unit 110."],
        [
          { tool: "select_workflow", input: { workflow_id: "emergencies", ...NULLS } },
          { text: "Is anyone hurt?" },
          EMERGENCY,
        ],
      );
      expect(records.orders).toMatchObject([{ name: "Robert", unit: "110" }]);
    });

    it("still trusts a null for a lookup, a work order and an office message, as the head does", async () => {
      const repair = await run(
        kind,
        ["This is Robert, unit 101. My toilet leaks."],
        [
          { tool: "select_workflow", input: { workflow_id: "report_repair", ...NULLS } },
          LOOKUP,
          LOOKUP,
          ORDER,
          OKAY,
        ],
        [{ name: "Robert Example", unit: "101" }],
      );
      expect(repair.lookups).toEqual([
        { name: "", unit_label: "" },
        { name: "", unit_label: "" },
      ]);
      for (const output of repair.outputs("lookup_resident"))
        expect(output).toMatch(/^Invalid input for lookup_resident: .*unit_label/);
      expect(repair.residentId).toBeNull();
      expect(repair.orders).toEqual([]);
      expect(repair.outputs("create_work_order")).toEqual([
        expect.stringContaining("Ask the caller for their full name and unit again"),
      ]);
      const ctx = {
        callerVerified: false,
        callerTurns: ["Hi, my name is Morgan Ellis, unit 101."],
        statedSelection: {
          name: null,
          unit: null,
          nameDropped: false,
          unitDropped: false,
          afterCallerTurns: 1,
        },
      } as CallContext;
      expect(withStatedName("save_custom_message", { callerStatedName: null }, ctx)).toEqual({
        callerStatedName: null,
      });
      expect(withStatedName("create_work_order", { caller_name: "" }, ctx)).toEqual({
        caller_name: "",
      });
    });
  },
);

describe.each<Kind>(["rebuilt", "long-lived"])(
  "a unit passed with its unit word on the %s agent",
  (kind) => {
    it.each(["Unit 101", "apartment 101", "Apt. 101", "#101", "unit #101", "No. 101"])(
      "keeps the bare unit from %j, so the lookup verifies the caller",
      async (given) => {
        const records = await run(
          kind,
          ["This is Robert, unit 101. My toilet leaks."],
          [
            {
              tool: "select_workflow",
              input: { workflow_id: "report_repair", caller_name: "Robert", caller_unit: given },
            },
            LOOKUP,
          ],
          [{ name: "Robert Example", unit: "101" }],
        );
        expect(records.selections).toMatchObject([{ caller: { name: "Robert", unit: "101" } }]);
        if (kind === "rebuilt")
          expect(records.lookups[0]).toEqual({ name: "Robert", unit_label: "101" });
        expect(records.residentId).not.toBeNull();
      },
    );

    it("counts a unit word with nothing after it as null", async () => {
      const records = await run(
        kind,
        ["This is Robert, unit 101. My toilet leaks."],
        [
          {
            tool: "select_workflow",
            input: { workflow_id: "report_repair", caller_name: "Robert", caller_unit: "Unit" },
          },
          LOOKUP,
          OKAY,
        ],
        [{ name: "Robert Example", unit: "101" }],
      );
      expect(records.selections).toMatchObject([
        {
          output: "Workflow selected. Caller said: name Robert. No unit kept for the caller.",
          caller: { name: "Robert", unit: null },
        },
      ]);
      expect(records.outputs("lookup_resident")).toEqual([
        expect.stringMatching(/^Invalid input for lookup_resident: .*unit_label/),
      ]);
      expect(records.residentId).toBeNull();
    });

    it.each([
      ["This is Robert, unit 12. I'm at 101 Main Street and my toilet leaks.", "101"],
      ["This is Robert, unit 12, call me at 555 201 4412, my toilet leaks.", "555"],
      ["This is Robert, unit 12. Is the two bedroom at $1,950 still open?", "950"],
    ])("drops %j given unit %s and falls back to the reader, as main", async (said, unit) => {
      const records = await run(
        kind,
        [said],
        [
          {
            tool: "select_workflow",
            input: { workflow_id: "report_repair", caller_name: "Robert", caller_unit: unit },
          },
          LOOKUP,
        ],
        [{ name: "Robert Example", unit: "12" }],
      );
      expect(records.selections).toMatchObject([
        {
          output:
            "Workflow selected. Caller said: name Robert. No unit kept for the caller. The unit given was not found in the caller's words.",
          caller: { name: "Robert", unit: null },
        },
      ]);
      if (kind === "rebuilt")
        expect(records.lookups[0]).toEqual({ name: "Robert", unit_label: "12" });
      expect(records.residentId).not.toBeNull();
    });
  },
);

describe("a unit that only appears inside a phone number, a price or an address", () => {
  it.each([
    [["Call me at 555 201 4412"], "555"],
    [["Call me at 555-201-4412"], "201"],
    [["Call me at (555) 201-4412"], "555"],
    [["Call me at 555.201.4412"], "4412"],
    [["the two bedroom at $1,950"], "950"],
    [["the two bedroom at $1,950"], "1950"],
    [["the two bedroom at $1950"], "1950"],
    [["the two bedroom at 1950 dollars"], "1950"],
    [["the two bedroom is 1,950 a month"], "950"],
    [["I'm at 101 Main Street"], "101"],
    [["I'm at 101 North Main St."], "101"],
    [["I live at 12 Oak Lane"], "12"],
    [["I'm at 4 Elm Court"], "4"],
    [["send it to 220 Lakeview Drive"], "220"],
    [["in at 10:30"], "10"],
    [["Unit 101"], "Unit"],
    [["Unit 101"], "#"],
    [["unit 12, call me at 101 843-555-0199"], "101"],
    [["unity 101 843-555-0199"], "101"],
  ])("is not confirmed: %j given %j", (turns, given) => {
    expect(confirmedCallerUnit(turns, given)).toBeNull();
  });

  it.each([
    [["unit 101, that's 101 Main Street"], "101", "101"],
    [["I'm in 555, call me at 555 201 4412"], "555", "555"],
    [["This is Robert, unit 101.", "Call me at 555 101 4412"], "101", "101"],
    [["I'm in 12 by the way"], "12", "12"],
    [["I'm in 4. Call me at 5551234"], "4", "4"],
    [["This is Robert, unit 101."], "Unit 101", "101"],
    [["This is Robert, unit 101."], "apartment 101", "101"],
    [["Apartment 4B please"], "Apartment 4B", "4B"],
    [["Apartment 4B please"], "Suite 4B", "4B"],
    [["unit #12."], "#12", "12"],
    [["Hi, I'm Morgan, unit 4B."], "4B", "4B"],
    [["unit #12."], "12", "12"],
    [["I'm in four b"], "4B", "4B"],
    [["Call me at five five five, two one two."], "212", "212"],
    [["unit 101 843-555-0199"], "101", "101"],
    [["Unit 101 843-555-0199"], "Unit 101", "101"],
    [["apartment 4B 843 555 0142"], "4B", "4B"],
    [["apt. 12 555 201 4412"], "12", "12"],
    [["unit number 950 $1,950"], "950", "950"],
    [["# 101 Main Street"], "101", "101"],
  ])("is kept: %j given %j", (turns, given, kept) => {
    expect(confirmedCallerUnit(turns, given)).toBe(kept);
  });

  it("stays fast on a long caller turn", () => {
    const filled = (piece: string, length: number) =>
      piece.repeat(Math.ceil(length / piece.length)).slice(0, length);
    const pieces = [
      "1 ",
      "1-",
      "1.",
      "(1) ",
      "1 - ",
      "$1,000 ",
      "$1,000",
      "1,000,",
      "1,",
      ",1",
      "1 a b c ",
      "1 N Main St ",
      "unit 101 843-555-0199 ",
      "1 $1,000 1-2 12 Oak Lane, ",
      "one oh one ",
    ];
    const turns = [
      ...pieces.map((piece) => filled(piece, 10_000)),
      `${filled("1,", 9_992)}dollars`,
      `${"1".repeat(9_992)} dollars`,
    ];
    for (const turn of turns)
      for (const given of ["1", "Unit 1", "101", "12", "4B"]) {
        const started = performance.now();
        confirmedCallerUnit([turn], given);
        expect(performance.now() - started).toBeLessThan(250);
      }
  });

  it("stays fast on a unit word followed by a long run of whitespace", () => {
    for (const length of [10_000, 40_000])
      for (const word of ["unit", "apt", "apt.", "apartment"])
        for (const space of [" ", "\t", "\n"]) {
          const turn = `${word}${space.repeat(length)}x`;
          for (const given of ["1", "Unit 1", "101", "12", "4B"]) {
            const started = performance.now();
            confirmedCallerUnit([turn], given);
            expect(performance.now() - started).toBeLessThan(250);
          }
        }
  });

  it.each([
    ["unit 4", "4", "4"],
    ["unit #4", "4", "4"],
    ["unit # 4", "4", "4"],
    ["unit  #  4B", "4B", "4B"],
    ["apt. #12", "12", "12"],
    ["apartment # one oh one", "101", "101"],
    ["unit#4", null, "4"],
    ["unit # x", null, "x"],
  ])("reads %j as unit %j and confirms %j", (turn, stated, confirmed) => {
    expect(statedIdentityInTurns([turn])).toEqual({ name: null, unit: stated });
    expect(confirmedCallerUnit([turn], confirmed)).toBe(confirmed);
  });
});
