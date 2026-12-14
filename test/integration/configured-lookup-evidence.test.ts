import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, expect, it } from "vitest";
import { buildTools } from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import {
  calls,
  callWorkflowLookupFailures,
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
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

async function fixture() {
  const { orgId, propertyId } = await seedOrg(db);
  const [property] = await db.select().from(properties).where(eq(properties.id, propertyId));
  const [unit] = await db.insert(units).values({ propertyId, label: "101" }).returning();
  if (!property || !unit) throw new Error("Missing fixtures");
  await db.insert(residents).values({ orgId, unitId: unit.id, name: "Rowan Leach" });
  const call = await store.createTextCall({
    orgId,
    propertyId,
    provider: "web",
    providerCallId: "lookup-evidence",
    channel: "web_chat",
    fromNumber: null,
    toNumber: null,
    recognition: { tier: "anonymous", reason: "disabled" },
  });
  const revision = resolveLineRevision(undefined, propertyId);
  await db
    .update(calls)
    .set({ sessionConfigSnapshot: JSON.stringify({ kind: "configured", revision }) })
    .where(eq(calls.id, call.id));
  const selected = await transitionWorkflow(db, {
    callId: call.id,
    orgId,
    propertyId,
    expectedEpoch: call.identityEpoch ?? "",
    workflowId: "report_repair",
    allowedCollectionIds: new Set(),
  });
  const ctx: CallContext = {
    callId: call.id,
    orgId,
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
    startedAt: call.startedAt,
  };
  const tools = buildTools({ db, callStore: store, ctx, log: pino({ level: "silent" }) });
  return { call, selected, ctx, tools };
}

it.each(["one oh one", "one zero one", "1 0 1", "unit 101", "one hundred and one"])(
  "corroborates realistic spoken unit %s across caller turns",
  async (spokenUnit) => {
    const { call, selected, ctx, tools } = await fixture();
    for (const content of ["My first name is Rowan", "Leach", `I live in ${spokenUnit}`]) {
      await store.appendTurn(call.id, { role: "caller", content }, undefined, selected.epoch);
    }
    const result = await tools.run("lookup_resident", { name: "Rowan Leach", unit_label: "101" });
    expect(result.output).toContain("Caller confirmed");
    expect(ctx.callerVerified).toBe(true);
  },
);

it("corroborates a spelled surname from the caller", async () => {
  const { call, selected, ctx, tools } = await fixture();
  await store.appendTurn(
    call.id,
    { role: "caller", content: "Rowan, L E A C H, unit one oh one" },
    undefined,
    selected.epoch,
  );
  expect(
    (await tools.run("lookup_resident", { name: "Rowan Leach", unit_label: "101" })).output,
  ).toContain("Caller confirmed");
  expect(ctx.callerVerified).toBe(true);
});

it.each(["agent", "tool"] as const)("does not accept identity stated only by %s", async (role) => {
  const { call, selected, ctx, tools } = await fixture();
  await store.appendTurn(
    call.id,
    role === "tool"
      ? {
          role,
          content: "Rowan Leach unit 101",
          toolName: "search_documents",
          toolOutput: { output: "Rowan Leach unit 101", isError: false },
        }
      : { role, content: "Rowan Leach unit 101" },
    undefined,
    selected.epoch,
  );
  const result = await tools.run("lookup_resident", { name: "Rowan Leach", unit_label: "101" });
  expect(result.output).toContain("No single resident matched");
  expect(ctx.callerVerified).toBe(false);
  expect((await store.findById(call.id))?.lookupAttempts).toBe(1);
  expect(await db.select().from(callWorkflowLookupFailures)).toHaveLength(1);
});

it("counts two uncorroborated attempts and permits unverified repair intake", async () => {
  const { call, selected, ctx, tools } = await fixture();
  await store.appendTurn(
    call.id,
    { role: "caller", content: "My faucet is leaking" },
    undefined,
    selected.epoch,
  );
  const input = { name: "Rowan Leach", unit_label: "101" };
  expect((await tools.run("lookup_resident", input)).output).toContain(
    "No single resident matched",
  );
  expect((await tools.run("lookup_resident", input)).output).toContain("lookup limit is reached");
  expect((await tools.run("lookup_resident", input)).output).toContain(
    "lookup limit has been reached",
  );
  expect((await store.findById(call.id))?.lookupAttempts).toBe(2);
  expect(await db.select().from(callWorkflowLookupFailures)).toHaveLength(2);
  expect(ctx.callerVerified).toBe(false);
  const result = await tools.run("create_work_order", {
    title: "Faucet leak",
    description: "Faucet is leaking",
    category: "plumbing",
    priority: "routine",
    access_notes: null,
    caller_name: "Rowan Leach",
    caller_unit: "101",
  });
  expect(result.isError).toBe(false);
  const [order] = await db.select().from(workOrders);
  expect(order).toMatchObject({ residentId: null, unitId: null });
});

it("does not use fuzzy matching to corroborate a name", async () => {
  const { call, selected, ctx, tools } = await fixture();
  await store.appendTurn(
    call.id,
    { role: "caller", content: "Rowan Leack, unit 101" },
    undefined,
    selected.epoch,
  );
  expect(
    (await tools.run("lookup_resident", { name: "Rowan Leach", unit_label: "101" })).output,
  ).toContain("No single resident matched");
  expect(ctx.callerVerified).toBe(false);
});

it.each([
  ["1 0 1", "1"],
  ["one hundred and one", "1"],
  ["one hundred and one", "100"],
  ["one thousand and one", "1"],
  ["one million one", "1"],
  ["one point five", "1"],
  ["1.5", "1"],
  ["1. 5", "1"],
  ["1,000", "1"],
  ["1,000", "1000"],
  ["1.5", "15"],
  ["1/2", "12"],
  ["1.23", "12.3"],
  ["15", "1.5"],
  ["15", "1/5"],
  ["15", "-15"],
  ["1–5", "15"],
  ["1٫5", "15"],
  ["1#5", "15"],
  ["1_5", "15"],
  ["1…#5", "1"],
  ["15", "1–5"],
  ["one and a half", "1"],
  ["one hundred twenty first", "1"],
  ["-1", "1"],
  ["negative one", "1"],
  ["−1", "1"],
  ["− 1", "1"],
  ["﹣1", "1"],
  ["1*", "1"],
])("does not treat part of spoken unit %s as unit %s", async (spoken, attempted) => {
  const { call, selected, ctx, tools } = await fixture();
  const [unit] = await db
    .insert(units)
    .values({ propertyId: ctx.property.id, label: attempted })
    .returning();
  if (!unit) throw new Error("Missing unit");
  await db.insert(residents).values({ orgId: ctx.orgId, unitId: unit.id, name: "Rowan Leach" });
  await store.appendTurn(
    call.id,
    { role: "caller", content: `Rowan Leach, unit ${spoken}` },
    undefined,
    selected.epoch,
  );
  expect(
    (await tools.run("lookup_resident", { name: "Rowan Leach", unit_label: attempted })).output,
  ).toContain("No single resident matched");
  expect(ctx.callerVerified).toBe(false);
  expect(await db.select().from(callWorkflowLookupFailures)).toHaveLength(1);
});

it("does not corroborate a unit from an attached suffix", async () => {
  const { call, selected, ctx, tools } = await fixture();
  await store.appendTurn(
    call.id,
    { role: "caller", content: "Rowan Leach, unit 101B" },
    undefined,
    selected.epoch,
  );
  expect(
    (await tools.run("lookup_resident", { name: "Rowan Leach", unit_label: "101" })).output,
  ).toContain("No single resident matched");
  expect(ctx.callerVerified).toBe(false);
});

it.each(["Rowan Leach, unit 101.", "Rowan Leach, unit 101, please"])(
  "accepts trailing punctuation in %s",
  async (content) => {
    const { call, selected, ctx, tools } = await fixture();
    await store.appendTurn(call.id, { role: "caller", content }, undefined, selected.epoch);
    expect(
      (await tools.run("lookup_resident", { name: "Rowan Leach", unit_label: "101" })).output,
    ).toContain("Caller confirmed");
    expect(ctx.callerVerified).toBe(true);
  },
);

it("corroborates a unit spoken over caller turns without using agent speech", async () => {
  const { call, selected, ctx, tools } = await fixture();
  for (const turn of [
    { role: "caller" as const, content: "Rowan Leach, unit one hundred" },
    { role: "agent" as const, content: "Go on" },
    { role: "caller" as const, content: "and one" },
  ]) {
    await store.appendTurn(call.id, turn, undefined, selected.epoch);
  }
  expect(
    (await tools.run("lookup_resident", { name: "Rowan Leach", unit_label: "101" })).output,
  ).toContain("Caller confirmed");
  expect(ctx.callerVerified).toBe(true);
});

it("accepts the same numeric punctuation in caller evidence and the lookup", async () => {
  const { call, selected, ctx, tools } = await fixture();
  const [unit] = await db
    .insert(units)
    .values({ propertyId: ctx.property.id, label: "1.5" })
    .returning();
  if (!unit) throw new Error("Missing unit");
  await db.insert(residents).values({ orgId: ctx.orgId, unitId: unit.id, name: "Rowan Leach" });
  await store.appendTurn(
    call.id,
    { role: "caller", content: "Rowan Leach, unit 1.5" },
    undefined,
    selected.epoch,
  );
  expect(
    (await tools.run("lookup_resident", { name: "Rowan Leach", unit_label: "1.5" })).output,
  ).toContain("Caller confirmed");
  expect(ctx.callerVerified).toBe(true);
});
