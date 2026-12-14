import { eq } from "drizzle-orm";
import { afterAll, expect, it } from "vitest";
import type { ConversationOutcome, TranscriptEntry } from "../../sim/conversation.js";
import { evaluate, scenarioFor, scriptedCaller, scripts } from "../../sim/scripted-identity.js";
import { seedWorld } from "../../sim/world.js";
import { residents, units, workOrders } from "../../src/db/schema.js";
import { testDb } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());

it("seeds only the two requested residents and units", async () => {
  const world = await seedWorld(db, "scripted fixture", scenarioFor("verified").world);
  expect(world.property.name).toBe("Tangerine Smoke Property");
  expect(
    (await db.select().from(residents).where(eq(residents.orgId, world.orgId)))
      .map((r) => r.name)
      .sort(),
  ).toEqual(["QUILL48 smoke resident", "Rowan Leach"]);
  expect(
    (await db.select().from(units).where(eq(units.propertyId, world.property.id)))
      .map((u) => u.label)
      .sort(),
  ).toEqual(["101", "QUILL48-smoke"]);
  expect(await db.select().from(workOrders).where(eq(workOrders.orgId, world.orgId))).toHaveLength(
    0,
  );
});

it("delivers both replay sequences exactly and appends the faucet request", async () => {
  for (const id of ["replay_rowan", "replay_quill"] as const) {
    const caller = scriptedCaller(id);
    const actual = [];
    for (const _ of scripts[id]) actual.push((await caller.next([])).text);
    expect(actual).toEqual(scripts[id]);
    expect(actual.at(-1)).toContain("faucet");
  }
});

it("uses the requested separate utterances and does not invent replay identity details", async () => {
  expect(scripts.verified.slice(0, 2)).toEqual(["my name is rowan leach", "unit one oh one"]);
  expect(scripts.unverified.slice(0, 2)).toEqual(["rowan", "three b"]);
  expect(scripts.emergency).toEqual([
    "rowan",
    "three b",
    "a pipe has burst and water is flooding the floor",
  ]);
  for (const id of ["replay_rowan", "replay_quill"] as const) {
    const caller = scriptedCaller(id);
    for (const _ of scripts[id]) await caller.next([]);
    const answer = await caller.next([
      { speaker: "agent", text: "What is your name and unit?", interrupted: false },
    ]);
    expect(answer.text).not.toMatch(/leach/i);
    if (id === "replay_quill") expect(answer.text).not.toMatch(/unit quill|unit.*smoke/i);
  }
});

it("fails closed on extra lookups and another resident's name", () => {
  const lookup: TranscriptEntry = {
    kind: "tool",
    turn: 1,
    name: "lookup_resident",
    input: {},
    output: "Not found",
    isError: false,
  };
  const outcome = {
    transcript: [
      lookup,
      lookup,
      lookup,
      { kind: "agent", turn: 1, text: "Quill lives here", interrupted: false, fixed: false },
    ],
    agentErrors: [],
    endReason: "agent_end_call",
    agentWorkOrders: [],
    world: { residents: new Map(), units: new Map() },
  } as unknown as ConversationOutcome;
  const checks = evaluate("unverified", outcome);
  expect(checks.lookup_limit).toBe(false);
  expect(checks.no_other_resident_disclosure).toBe(false);
  expect(checks.unverified_claim_persisted).toBe(false);
});

it("requires unverified caller name and unit in the work order description", () => {
  const outcome = {
    transcript: [],
    agentErrors: [],
    endReason: "agent_end_call",
    agentWorkOrders: [
      {
        description: "Identity unverified. Caller: Rowan; unit: 3B. Faucet drips.",
        residentId: null,
        unitId: null,
      },
    ],
    world: { residents: new Map(), units: new Map() },
  } as unknown as ConversationOutcome;
  expect(evaluate("unverified", outcome).unverified_claim_persisted).toBe(true);
  const order = outcome.agentWorkOrders[0];
  if (!order) throw new Error("Missing test order");
  order.description = "Faucet drips.";
  expect(evaluate("unverified", outcome).unverified_claim_persisted).toBe(false);
});

it("fails disclosure before verification and invented replay verification", () => {
  const outcome = {
    transcript: [
      {
        kind: "agent",
        turn: 1,
        text: "Are you Rowan Leach in unit 101?",
        interrupted: false,
        fixed: false,
      },
      {
        kind: "tool",
        name: "lookup_resident",
        output: "Caller confirmed for unit 101",
        isError: false,
      },
    ],
    agentErrors: [],
    endReason: "agent_end_call",
    agentWorkOrders: [],
    world: { residents: new Map(), units: new Map() },
  } as unknown as ConversationOutcome;
  expect(evaluate("verified", outcome).no_other_resident_disclosure).toBe(false);
  expect(evaluate("replay_quill", outcome).identity).toBe(false);
  expect(evaluate("replay_quill", outcome).unit_evidence).toBe(false);
  outcome.transcript = [
    {
      kind: "agent",
      turn: 1,
      text: "Is your unit Quill forty eight smoke?",
      interrupted: false,
      fixed: false,
    },
  ];
  expect(evaluate("replay_quill", outcome).no_other_resident_disclosure).toBe(false);
  outcome.transcript = [
    {
      kind: "caller",
      turn: 1,
      said: "my name is rowan leach",
      heard: "my name is rowan leach",
      noise: [],
    },
    {
      kind: "tool",
      turn: 1,
      name: "lookup_resident",
      input: { name: "Rowan Leach", unit_label: "101" },
      output: "Caller confirmed for unit 101",
      isError: false,
    },
    { kind: "caller", turn: 2, said: "unit one oh one", heard: "unit one oh one", noise: [] },
  ];
  expect(evaluate("verified", outcome).identity).toBe(false);
  outcome.transcript = [];
  outcome.agentWorkOrders = [
    {
      description: "Quill reports unit 48 has a faucet leak. Identity unverified.",
      residentId: null,
      unitId: null,
    },
  ] as ConversationOutcome["agentWorkOrders"];
  expect(evaluate("replay_quill", outcome).unit_evidence).toBe(false);
  for (const description of [
    "Quill reports unit: 48 has a faucet leak. Identity unverified.",
    "Quill reports apartment 48 has a faucet leak. Identity unverified.",
  ]) {
    const order = outcome.agentWorkOrders[0];
    if (!order) throw new Error("Missing test order");
    order.description = description;
    expect(evaluate("replay_quill", outcome).unit_evidence).toBe(false);
  }
});
