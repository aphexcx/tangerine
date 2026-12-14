import { eq, sql } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTools, EMERGENCY_LOOKUP_WAIT_MS } from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { CallStore } from "../../src/calls/store.js";
import { restoreCallContext } from "../../src/channels/context.js";
import { cutDbHistory, parseHistoryBoundary } from "../../src/channels/history-boundary.js";
import { profileFor } from "../../src/channels/types.js";
import {
  type CallTurn,
  calls,
  documents,
  events,
  properties,
  residents,
  units,
  webhookDeliveries,
  webhookEndpoints,
  workOrderNotes,
  workOrders,
} from "../../src/db/schema.js";
import { workOrderToJson } from "../../src/storage/serialize.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const CALL_SID = "CA0000000000000000000000000000001";

async function seed() {
  const { orgId, propertyId } = await seedOrg(db);
  const [unit4b, unit2a] = await db
    .insert(units)
    .values([
      { propertyId, label: "4B" },
      { propertyId, label: "2A" },
    ])
    .returning();
  if (!unit4b || !unit2a) throw new Error("no units");
  const [jane] = await db
    .insert(residents)
    .values([
      { orgId, unitId: unit4b.id, name: "Jane Doe", phone: "+15550002000" },
      { orgId, unitId: unit2a.id, name: "Sam Lee", phone: "+15550003000" },
    ])
    .returning();
  if (!jane) throw new Error("no resident");
  const store = new CallStore(db);
  const call = await store.createInbound({
    orgId,
    propertyId,
    twilioCallSid: CALL_SID,
    fromNumber: "+15559990000",
    toNumber: "+15550001000",
  });
  const property = await db.query.properties.findFirst({ where: eq(properties.id, propertyId) });
  if (!property) throw new Error("no property");
  const ctx: CallContext = {
    callId: call.id,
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
    identityEpoch: call.identityEpoch ?? undefined,
  };
  const tools = buildTools({ db, callStore: store, ctx, log: pino({ level: "silent" }) });
  return { orgId, propertyId, unit4b, unit2a, jane, call, ctx, tools, store };
}

async function callRow(id: string) {
  const [row] = await db.select().from(calls).where(eq(calls.id, id));
  return row;
}

async function subscribe(orgId: string) {
  await db.insert(webhookEndpoints).values({
    orgId,
    url: "https://pm.example.com/hooks",
    secret: "whsec_test",
    events: ["work_order.updated"],
  });
}

async function expectOneUpdate(workOrderId: string | undefined, changed: string[]) {
  const [order] = await db
    .select()
    .from(workOrders)
    .where(eq(workOrders.id, workOrderId ?? ""));
  if (!order) throw new Error("no work order");
  const updates = await db.select().from(events).where(eq(events.type, "work_order.updated"));
  expect(updates.map((row) => row.data)).toEqual([{ workOrder: workOrderToJson(order), changed }]);
  const deliveries = await db.select().from(webhookDeliveries);
  expect(deliveries.map(({ eventId, payload }) => ({ eventId, payload }))).toEqual([
    { eventId: updates[0]?.id, payload: updates[0]?.data },
  ]);
}

describe("lookup_resident", () => {
  it("clears leasing preferences when the verified subject changes", async () => {
    const { call, tools, store } = await seed();
    expect(
      (await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" })).isError,
    ).toBe(false);
    await db
      .update(calls)
      .set({ statedLeasingPreferences: { bedrooms: 2 } })
      .where(eq(calls.id, call.id));
    expect(
      (await tools.run("lookup_resident", { name: "Sam Lee", unit_label: "2A" })).isError,
    ).toBe(false);
    expect((await store.findById(call.id))?.statedLeasingPreferences).toBeNull();
  });
  it("logs a life-safety emergency with caller-stated identity without attempting lookup", async () => {
    const { call, tools } = await seed();
    expect(await db.select().from(documents)).toEqual([]);
    const result = await tools.run("escalate_emergency", {
      summary: "Gas smell",
      category: "safety",
      emergency_type: "gas",
      callback_number: null,
      caller_name: "Alex Example",
      caller_unit: "2A",
    });
    expect(result.isError).toBe(false);
    expect(result.output).toContain("Leave the area and call nine one one now");
    expect(result.output).toContain("Connecting you to the emergency line now");
    expect((await callRow(call.id))?.lookupAttempts).toBe(0);
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order).toMatchObject({ residentId: null, unitId: null, priority: "emergency" });
    expect(order?.description).toContain("Identity unverified.");
    expect(order?.description).toContain("Unverified caller-stated name: Alex Example");
    expect(order?.description).toContain("Unverified caller-stated unit: 2A");
  });
  it("ends a person-in-danger call with 911 advice and no transfer, logging the unconfirmed caller ID", async () => {
    const { call, ctx, tools } = await seed();
    expect(ctx.property.emergencyContactPhone).toBeTruthy();
    const result = await tools.run("escalate_emergency", {
      summary: "Neighbor collapsed in the hallway and is not responding",
      category: null,
      emergency_type: "person_in_danger",
      callback_number: null,
      caller_name: null,
      caller_unit: null,
    });
    expect(result.isError).toBe(false);
    expect(result.endCall?.reason).toBe("emergency");
    expect(result.output).toContain(
      "Call nine one one now. If anyone there is a danger to you, get to a safe place. Your emergency has been logged. Goodbye.",
    );
    expect(result.output).not.toMatch(/Connecting you|What number/);
    const orders = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ title: "Person in danger reported", priority: "emergency" });
    expect(orders[0]?.description).toContain("Unconfirmed caller ID: +15559990000");
    expect(await callRow(call.id)).toMatchObject({
      handoffReason: "emergency",
      pendingEmergencyCallback: false,
      handoffData: { emergencyType: "person_in_danger", callbackNumber: null },
    });
    const created = await db.select().from(events).where(eq(events.type, "work_order.created"));
    expect(created).toHaveLength(1);
  });
  it("classifies the record the transfer check wrote instead of filing a second one", async () => {
    const { orgId, propertyId, call, tools } = await seed();
    await subscribe(orgId);
    const [gate] = await db
      .insert(workOrders)
      .values({
        orgId,
        propertyId,
        callId: call.id,
        status: "open",
        category: "safety",
        priority: "emergency",
        title: "Emergency reported before a transfer",
        description: "The transfer check found an emergency before the caller was connected.",
      })
      .returning();
    const result = await tools.run("escalate_emergency", {
      summary: "Someone is trying to break in and the caller is inside",
      category: null,
      emergency_type: "person_in_danger",
      callback_number: null,
      caller_name: null,
      caller_unit: null,
    });
    expect(result.endCall?.reason).toBe("emergency");
    const orders = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(orders).toHaveLength(1);
    expect(orders[0]?.id).toBe(gate?.id);
    expect(orders[0]?.title).toBe("Person in danger reported");
    expect(orders[0]?.description).toContain("Escalation: Someone is trying to break in");
    expect((await callRow(call.id))?.handoffData).toMatchObject({
      emergencyType: "person_in_danger",
      workOrderId: gate?.id,
    });
    await expectOneUpdate(gate?.id, ["title", "category", "description"]);
  });
  it("keeps a person in danger off the transfer line after an earlier gas escalation", async () => {
    const { orgId, call, tools } = await seed();
    await subscribe(orgId);
    const base = { category: null, callback_number: null, caller_name: null, caller_unit: null };
    await tools.run("escalate_emergency", { ...base, summary: "Gas smell", emergency_type: "gas" });
    const result = await tools.run("escalate_emergency", {
      ...base,
      summary: "My neighbor collapsed from the fumes",
      emergency_type: "person_in_danger",
    });
    expect(result.output).not.toContain("Connecting you");
    expect(result.output).toContain("Call nine one one now.");
    await tools.run("escalate_emergency", {
      ...base,
      summary: "Still not breathing",
      emergency_type: "person_in_danger",
    });
    expect((await callRow(call.id))?.handoffData?.emergencyType).toBe("person_in_danger");
    const orders = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(orders).toHaveLength(1);
    expect(orders[0]?.description.split("Escalation:")).toHaveLength(2);
    await expectOneUpdate(orders[0]?.id, ["title", "category", "description"]);
  });
  it("attributes the transfer check's record to a verified caller who escalates", async () => {
    const { orgId, propertyId, call, jane, tools } = await seed();
    await subscribe(orgId);
    expect(
      (await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" })).isError,
    ).toBe(false);
    const [gate] = await db
      .insert(workOrders)
      .values({
        orgId,
        propertyId,
        callId: call.id,
        status: "open",
        category: "safety",
        priority: "emergency",
        title: "Emergency reported before a transfer",
        description:
          "The transfer check found an emergency before the caller was connected.\n\nIdentity unverified.",
      })
      .returning();
    await tools.run("escalate_emergency", {
      summary: "Water pouring through the ceiling",
      category: "plumbing",
      emergency_type: "property",
      callback_number: null,
      caller_name: null,
      caller_unit: null,
    });
    const orders = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({
      id: gate?.id,
      residentId: jane.id,
      unitId: jane.unitId,
      title: "Emergency reported by phone",
    });
    expect(orders[0]?.description).toContain("Identity verified later in the call.");
    expect(orders[0]?.description).not.toContain("Identity unverified.");
    await expectOneUpdate(gate?.id, ["title", "category", "residentId", "unitId", "description"]);
  });
  it("attributes an existing emergency to a verified caller who escalates again", async () => {
    const { orgId, propertyId, call, jane, tools } = await seed();
    await subscribe(orgId);
    expect(
      (await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" })).isError,
    ).toBe(false);
    const [prior] = await db
      .insert(workOrders)
      .values({
        orgId,
        propertyId,
        callId: call.id,
        status: "open",
        category: "plumbing",
        priority: "emergency",
        title: "Emergency reported by phone",
        description: "Water flooding the floor.\n\nIdentity unverified.",
      })
      .returning();
    await tools.run("escalate_emergency", {
      summary: "Water reaching the outlets",
      category: "electrical",
      emergency_type: "property",
      callback_number: null,
      caller_name: null,
      caller_unit: null,
    });
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order).toMatchObject({
      id: prior?.id,
      category: "plumbing",
      residentId: jane.id,
      unitId: jane.unitId,
    });
    await expectOneUpdate(prior?.id, ["residentId", "unitId", "description"]);
  });
  it("attributes an unattributed order a verified caller upgrades to an emergency", async () => {
    const { orgId, propertyId, call, jane, tools, ctx } = await seed();
    await subscribe(orgId);
    ctx.toolPolicy = "single_call_work_order";
    expect(
      (await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" })).isError,
    ).toBe(false);
    const [prior] = await db
      .insert(workOrders)
      .values({
        orgId,
        propertyId,
        callId: call.id,
        status: "open",
        category: "plumbing",
        priority: "routine",
        title: "Leak under the sink",
        description: "Slow leak under the sink.\n\nIdentity unverified.",
      })
      .returning();
    await tools.run("escalate_emergency", {
      summary: "Water now pouring onto the floor",
      category: "plumbing",
      emergency_type: "property",
      callback_number: null,
      caller_name: null,
      caller_unit: null,
    });
    const orders = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({
      id: prior?.id,
      priority: "emergency",
      residentId: jane.id,
      unitId: jane.unitId,
    });
    expect(orders[0]?.description).toContain("Identity verified later in the call.");
    await expectOneUpdate(prior?.id, [
      "priority",
      "category",
      "residentId",
      "unitId",
      "description",
    ]);
  });
  it("retitles an order an unverified caller upgrades to a person in danger", async () => {
    const { orgId, propertyId, call, tools, ctx } = await seed();
    await subscribe(orgId);
    ctx.toolPolicy = "single_call_work_order";
    const [prior] = await db
      .insert(workOrders)
      .values({
        orgId,
        propertyId,
        callId: call.id,
        status: "open",
        category: "plumbing",
        priority: "routine",
        title: "Leak under the sink",
        description: "Slow leak under the sink.",
      })
      .returning();
    await tools.run("escalate_emergency", {
      summary: "My roommate slipped in the water and is not responding",
      category: null,
      emergency_type: "person_in_danger",
      callback_number: null,
      caller_name: null,
      caller_unit: null,
    });
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order).toMatchObject({
      id: prior?.id,
      priority: "emergency",
      title: "Person in danger reported",
      residentId: null,
    });
    await expectOneUpdate(prior?.id, ["priority", "title", "category", "description"]);
  });
  it("adds caller-stated identity to an existing emergency during callback confirmation", async () => {
    const { call, tools } = await seed();
    const emergency = {
      summary: "Water flooding the floor",
      category: "plumbing",
      emergency_type: "property",
    };
    await tools.run("escalate_emergency", { ...emergency, callback_number: null });
    await subscribe(call.orgId);
    const repeat = {
      ...emergency,
      callback_number: "+15555550123",
      caller_name: "Rowan",
      caller_unit: "three b",
    };
    await tools.run("escalate_emergency", repeat);
    await tools.run("escalate_emergency", repeat);
    const orders = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(orders).toHaveLength(1);
    expect(orders[0]?.description).toContain("Unverified caller-stated name: Rowan");
    expect(orders[0]?.description).toContain("Unverified caller-stated unit: three b");
    expect((await callRow(call.id))?.handoffData?.summary).toContain(
      "Unverified caller-stated unit: three b",
    );
    await expectOneUpdate(orders[0]?.id, ["description"]);
  });
  it("sends caller-stated identity added to an emergency whose callback is already confirmed", async () => {
    const { call, tools } = await seed();
    const emergency = {
      summary: "Water flooding the floor",
      category: "plumbing",
      emergency_type: "property",
      callback_number: "+15555550123",
    };
    await tools.run("escalate_emergency", emergency);
    await subscribe(call.orgId);
    await tools.run("escalate_emergency", { ...emergency, caller_name: "Rowan" });
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order?.description).toContain("Unverified caller-stated name: Rowan");
    await expectOneUpdate(order?.id, ["description"]);
  });
  it("sends the confirmed callback number added to an existing emergency", async () => {
    const { call, tools } = await seed();
    const emergency = {
      summary: "Water flooding the floor",
      category: "plumbing",
      emergency_type: "property",
    };
    await tools.run("escalate_emergency", { ...emergency, callback_number: null });
    await subscribe(call.orgId);
    await tools.run("escalate_emergency", { ...emergency, callback_number: "+15555550123" });
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order?.description).toContain("Callback number the caller gave: +15555550123");
    await expectOneUpdate(order?.id, ["description"]);
  });
  it("reserves two attempts across rebuilt tools even without persisted tool results", async () => {
    const { call, ctx, tools, store } = await seed();
    const input = { name: "Unknown Person", unit_label: "4B" };
    expect((await tools.run("lookup_resident", input)).output).toContain("No single resident");
    const restored = { ...ctx, lookupAttempts: 0, priorToolTurns: [] };
    const rebuilt = buildTools({
      db,
      callStore: store,
      ctx: restored,
      log: pino({ level: "silent" }),
    });
    expect((await rebuilt.run("lookup_resident", input)).output).toContain("limit is reached");
    expect(
      (await rebuilt.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" })).output,
    ).toContain("limit has been reached");
    expect((await callRow(call.id))?.lookupAttempts).toBe(2);
    expect(restored.callerVerified).toBe(false);
    await rebuilt.run("create_work_order", {
      title: "Fix faucet",
      description: "Faucet leaks",
      category: "plumbing",
      priority: "routine",
      access_notes: null,
    });
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order).toMatchObject({ residentId: null, unitId: null });
    expect(order?.description).toContain("Unverified caller-stated name: Unknown Person");
    expect(order?.description).toContain("Unverified caller-stated unit: 4B");
  });
  it("does not restore an inferred unit when the model explicitly reports it unknown", async () => {
    const { call, tools } = await seed();
    await tools.run("lookup_resident", { name: "Quill", unit_label: "48" });
    await tools.run("create_work_order", {
      title: "Fix faucet",
      description: "Faucet leaks",
      category: "plumbing",
      priority: "routine",
      access_notes: null,
      caller_name: "Quill",
      caller_unit: null,
    });
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order?.description).toContain("Unverified caller-stated name: Quill");
    expect(order?.description).not.toContain("Unverified caller-stated unit:");
  });
  it("turns a handler that throws into an error result, and the next tool call still runs", async () => {
    const { tools } = await seed();
    const order = {
      title: "Fix faucet",
      description: "Faucet leaks",
      category: "plumbing",
      priority: "routine",
      access_notes: null,
    };
    const broken = vi.spyOn(db, "transaction").mockRejectedValueOnce(new Error("database gone"));
    const failed = await tools.run("create_work_order", order);
    expect(broken).toHaveBeenCalled();
    broken.mockRestore();
    expect(failed.isError).toBe(true);
    expect(failed.output).toContain("create_work_order tool failed");
    expect((await tools.run("create_work_order", order)).isError).toBe(false);
  });

  it("logs every tool line with one component and the transport's one callId", async () => {
    const { call, ctx, store } = await seed();
    const lines: string[] = [];
    const tools = buildTools({
      db,
      callStore: store,
      ctx,
      log: pino({}, { write: (line: string) => lines.push(line) }).child({ callId: call.id }),
    });
    await tools.run("create_work_order", {
      title: "Fix faucet",
      description: "Faucet leaks",
      category: "plumbing",
      priority: "routine",
      access_notes: null,
    });
    const saved = lines.find((line) => line.includes('"msg":"work order saved from call"'));
    expect(saved?.match(/"component":/g)).toHaveLength(1);
    expect(saved?.match(/"callId":/g)).toHaveLength(1);
    expect(JSON.parse(saved ?? "{}")).toMatchObject({ component: "agent-tools", callId: call.id });
  });
  it("matches spoken unit and name forms without leaving the property", async () => {
    const { orgId, propertyId, call, tools } = await seed();
    const [local] = await db
      .insert(units)
      .values({ propertyId, label: "QUILL48-smoke" })
      .returning();
    if (!local) throw new Error("no unit");
    const [person] = await db
      .insert(residents)
      .values({ orgId, unitId: local.id, name: "QUILL48 smoke resident" })
      .returning();
    const [other] = await db
      .insert(properties)
      .values({
        orgId,
        name: "Other",
        address: "Other address",
        phoneNumber: "+15551111111",
        timezone: "America/New_York",
      })
      .returning();
    if (!other) throw new Error("no other property");
    const [otherUnit] = await db
      .insert(units)
      .values({ propertyId: other.id, label: "QUILL48-smoke" })
      .returning();
    if (!otherUnit) throw new Error("no other unit");
    await db
      .insert(residents)
      .values({ orgId, unitId: otherUnit.id, name: "QUILL48 smoke resident" });
    const result = await tools.run("lookup_resident", {
      name: "Q u i l l four eight",
      unit_label: "quill forty eight dash smoke",
    });
    expect(result.output).toContain("Caller confirmed");
    expect(await callRow(call.id)).toMatchObject({ residentId: person?.id, unitId: local.id });
  });

  it("checks all residents for ambiguity even after fifty rows", async () => {
    const { orgId, unit4b, call, tools } = await seed();
    await db.insert(residents).values(
      Array.from({ length: 55 }, (_, i) => ({
        orgId,
        unitId: unit4b.id,
        name: `Other Resident ${i}`,
      })),
    );
    await db.insert(residents).values({ orgId, unitId: unit4b.id, name: "Jane Roe" });
    const result = await tools.run("lookup_resident", { name: "Jane", unit_label: "four b" });
    expect(result.output).toContain("No single resident matched");
    expect(await callRow(call.id)).toMatchObject({ residentId: null, unitId: null });
  });

  it("rolls back a linked identity when the transaction is interrupted", async () => {
    const { call, ctx, tools, store } = await seed();
    const original = store.setResidentWithin.bind(store);
    vi.spyOn(store, "setResidentWithin").mockImplementation(async (...args) => {
      await original(...args);
      throw new Error("synthetic interruption");
    });
    const result = await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
    expect(result.isError).toBe(true);
    expect(await callRow(call.id)).toMatchObject({
      residentId: null,
      unitId: null,
      lookupEvidence: null,
    });
    expect(ctx.callerVerified).toBe(false);
    expect(ctx.resident).toBeNull();
  });

  it("restores verification when lookup commits before its tool turn", async () => {
    const { call, tools, store } = await seed();
    const result = await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
    expect(result.isError).toBe(false);
    const loaded = await store.loadContext(call.id);
    if (!loaded) throw new Error("missing call context");
    expect(loaded.resident).not.toBeNull();
    expect(loaded.unit).not.toBeNull();
    expect(
      restoreCallContext({
        resident: loaded.resident,
        unit: loaded.unit,
        pendingEmergencyCallback: false,
        lookupEvidence: loaded.call.lookupEvidence,
      }).callerVerified,
    ).toBe(true);
  });

  it("restores a replacement from its own committed lookup without its turn", async () => {
    const { call, tools, store } = await seed();
    const first = await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
    await store.appendTurn(call.id, {
      role: "tool",
      content: first.output,
      toolName: "lookup_resident",
      toolOutput: { output: first.output, isError: first.isError },
      durationMs: null,
    });
    const replacement = await tools.run("lookup_resident", { name: "Sam Lee", unit_label: "2A" });
    expect(replacement.isError).toBe(false);
    const loaded = await store.loadContext(call.id);
    if (!loaded) throw new Error("missing call context");
    expect(loaded.resident?.name).toBe("Sam Lee");
    expect(loaded.unit?.label).toBe("2A");
    expect(
      restoreCallContext({
        resident: loaded.resident,
        unit: loaded.unit,
        pendingEmergencyCallback: false,
        lookupEvidence: loaded.call.lookupEvidence,
      }).callerVerified,
    ).toBe(true);
  });

  it("clears lookup evidence when the identity is replaced without another lookup", async () => {
    const { call, tools, store } = await seed();
    await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
    const before = await store.loadContext(call.id);
    if (!before) throw new Error("missing call context");
    await store.setResident(call.id, null, null);
    const after = await store.loadContext(call.id);
    expect(before.call.lookupEvidence).not.toBeNull();
    expect(after?.call.lookupEvidence).toBeNull();
  });

  it("excludes a stale subject's response persisted after replacement", async () => {
    const { call, tools, store } = await seed();
    await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
    const oldEpoch = (await store.findById(call.id))?.identityEpoch;
    if (!oldEpoch) throw new Error("missing identity epoch");
    await tools.run("lookup_resident", { name: "Sam Lee", unit_label: "2A" });
    await tools.run("lookup_resident", { name: "Sam Lee", unit_label: "2A" });
    await expect(
      store.appendTurn(
        call.id,
        { role: "agent", content: "Old subject private context" },
        undefined,
        oldEpoch,
      ),
    ).rejects.toThrow("Identity epoch mismatch");
    const loaded = await store.loadContext(call.id);
    if (!loaded) throw new Error("missing call context");
    const history = cutDbHistory(
      parseHistoryBoundary(loaded.call.historyBoundary),
      await store.listTurns(call.id),
    );
    expect(history.map((turn) => turn.content)).not.toContain("Old subject private context");
  });

  it("does not reuse a previous subject's work order or emergency callback", async () => {
    const { call, tools, ctx, store } = await seed();
    ctx.toolPolicy = "single_call_work_order";
    await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
    const first = await tools.run("escalate_emergency", {
      summary: "Private first subject issue",
      category: "safety",
      emergency_type: "property",
      callback_number: "+15550001111",
    });
    expect(first.isError).toBe(false);
    const secondLookup = await tools.run("lookup_resident", { name: "Sam Lee", unit_label: "2A" });
    expect(secondLookup.isError).toBe(false);
    const loaded = await store.loadContext(call.id);
    expect(loaded?.call.handoffData).toEqual({ emergencyType: "property" });
    const second = await tools.run("escalate_emergency", {
      summary: "Second subject issue",
      category: "safety",
      emergency_type: "property",
      callback_number: null,
    });
    expect(second.isError).toBe(false);
    const rows = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(rows).toHaveLength(2);
    expect(
      rows.find((row) => row.description.includes("Second subject issue"))?.description,
    ).not.toContain("Private first subject issue");
    expect((await store.findById(call.id))?.handoffData?.callbackNumber).toBeNull();
  });

  it("rotates the epoch when a malformed history boundary is repaired", async () => {
    const { call, tools, store } = await seed();
    await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
    const old = await store.findById(call.id);
    await db.update(calls).set({ historyBoundary: "malformed" }).where(eq(calls.id, call.id));
    const result = await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
    expect(result.isError).toBe(false);
    expect((await store.findById(call.id))?.identityEpoch).not.toBe(old?.identityEpoch);
  });

  it("does not relink an unassigned old-subject order during a subject switch", async () => {
    const { call, tools, ctx } = await seed();
    await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
    const [prior] = await db
      .insert(workOrders)
      .values({
        orgId: ctx.orgId,
        propertyId: ctx.property.id,
        callId: call.id,
        title: "Previous private issue",
        description: "Previous subject details",
        priority: "emergency",
      })
      .returning();
    if (!prior) throw new Error("missing order");
    await tools.run("lookup_resident", { name: "Sam Lee", unit_label: "2A" });
    await tools.run("lookup_resident", { name: "Sam Lee", unit_label: "2A" });
    const [after] = await db.select().from(workOrders).where(eq(workOrders.id, prior.id));
    expect(after).toMatchObject({ residentId: null, unitId: null });
    expect(ctx.openWorkOrders.map((row) => row.id)).not.toContain(prior.id);
  });

  it("confirms only when the stated name matches a resident of the stated unit", async () => {
    const { unit4b, jane, call, ctx, tools } = await seed();
    for (const input of [
      { name: "Jane", unit_label: "2A" },
      { name: "Sam", unit_label: "4B" },
      { name: "a", unit_label: "4B" },
      { name: "Jane", unit_label: "9Z" },
    ]) {
      await db.update(calls).set({ lookupAttempts: 0 }).where(eq(calls.id, call.id));
      const r = await tools.run("lookup_resident", input);
      expect(r.isError).toBe(false);
      expect(r.output).toContain("No single resident matched");
      expect(r.output).not.toMatch(/Jane|Doe|Sam|Lee/);
    }
    expect(ctx.callerVerified).toBe(false);
    expect((await callRow(call.id))?.residentId).toBeNull();

    await db.update(calls).set({ lookupAttempts: 0 }).where(eq(calls.id, call.id));
    const r = await tools.run("lookup_resident", { name: "jane", unit_label: "4b" });
    expect(r.output).toBe("Caller confirmed for unit 4B. The call is now linked.");
    expect(ctx.callerVerified).toBe(true);
    expect(ctx.resident?.id).toBe(jane.id);
    expect(ctx.unit?.id).toBe(unit4b.id);
    expect(await callRow(call.id)).toMatchObject({ residentId: jane.id, unitId: unit4b.id });
  });

  it("matches a unit label spoken with a space or hyphen", async () => {
    for (const unit_label of ["4 B", "4-b"]) {
      const { ctx, tools } = await seed();
      const r = await tools.run("lookup_resident", { name: "Jane Doe", unit_label });
      expect(r.output).toBe("Caller confirmed for unit 4B. The call is now linked.");
      expect(ctx.callerVerified).toBe(true);
      await truncateAll(db);
    }
  });

  it("refuses to confirm a unit label that could mean more than one unit, then confirms the exact one", async () => {
    const { orgId, propertyId, call, ctx, tools } = await seed();
    const [oneTwelve, elevenTwo] = await db
      .insert(units)
      .values([
        { propertyId, label: "1-12" },
        { propertyId, label: "11-2" },
      ])
      .returning();
    if (!oneTwelve || !elevenTwo) throw new Error("no units");
    await db.insert(residents).values({ orgId, unitId: oneTwelve.id, name: "Ana Ruiz" });
    for (const unit_label of ["112", "1 1 2", "one twelve"]) {
      await db.update(calls).set({ lookupAttempts: 0 }).where(eq(calls.id, call.id));
      const r = await tools.run("lookup_resident", { name: "Ana Ruiz", unit_label });
      expect(r.isError).toBe(false);
      expect(r.output).toMatch(/^Not confirmed: that unit label could mean more than one unit/);
      expect(r.output).toContain("do not ask again: call escalate_emergency now.");
      expect(r.output).not.toMatch(/Ana|Ruiz|1-12|11-2/);
    }
    expect(ctx.callerVerified).toBe(false);
    expect((await callRow(call.id))?.residentId).toBeNull();

    await db.update(calls).set({ lookupAttempts: 0 }).where(eq(calls.id, call.id));
    const wrongSeparator = await tools.run("lookup_resident", {
      name: "Ana Ruiz",
      unit_label: "11 2",
    });
    expect(wrongSeparator.output).toContain("unit label could mean more than one unit");
    expect(ctx.callerVerified).toBe(false);

    const r = await tools.run("lookup_resident", { name: "Ana Ruiz", unit_label: "1 - 12" });
    expect(r.output).toContain("unit label could mean more than one unit");
    expect(await callRow(call.id)).toMatchObject({ residentId: null, unitId: null });
  });

  it("tells the model not to ask a life-safety caller again when the lookup fails", async () => {
    const { tools } = await seed();
    const r = await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "9Z" });
    expect(r.output).toContain(
      "If the caller reported a person in danger, gas, fire, smoke or a carbon monoxide alarm, do not ask again: call escalate_emergency now.",
    );
  });

  it("exposes open work orders only after confirmation, and only for the confirmed unit", async () => {
    const { orgId, propertyId, unit4b, unit2a, ctx, tools } = await seed();
    await db.insert(workOrders).values([
      {
        orgId,
        propertyId,
        unitId: unit4b.id,
        status: "open",
        category: "plumbing",
        priority: "routine",
        title: "Fix leaking faucet in 4B",
        description: "drips",
      },
      {
        orgId,
        propertyId,
        unitId: unit2a.id,
        status: "open",
        category: "electrical",
        priority: "urgent",
        title: "Outlet sparking in 2A",
        description: "sparks",
      },
    ]);
    const before = await tools.run("get_open_work_orders", {});
    expect(before.isError).toBe(true);
    expect(before.output).not.toContain("faucet");

    await tools.run("lookup_resident", { name: "Doe", unit_label: "4B" });
    expect(ctx.callerVerified).toBe(true);
    const after = await tools.run("get_open_work_orders", {});
    expect(after.isError).toBe(false);
    expect(after.output).toContain("Fix leaking faucet in 4B");
    expect(after.output).not.toContain("2A");
  });
});

describe("emergency before confirmation", () => {
  it.each([false, true])(
    "keeps a failed live lookup anonymous through reload and callback completion (existing order: %s)",
    async (existingOrder) => {
      const { jane, unit4b, call, ctx, tools, store } = await seed();
      ctx.property.emergencyContactPhone = null;
      ctx.resident = jane;
      ctx.unit = unit4b;
      await db
        .update(calls)
        .set({ residentId: jane.id, unitId: unit4b.id })
        .where(eq(calls.id, call.id));
      vi.spyOn(store, "authorizeIdentity").mockResolvedValue(false);
      const lookup = await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
      expect(lookup.output).toContain("No single resident matched");
      const loaded = await store.loadContext(call.id);
      if (!loaded) throw new Error("missing call context");
      if (existingOrder) {
        await db.insert(workOrders).values({
          orgId: ctx.orgId,
          propertyId: ctx.property.id,
          callId: call.id,
          residentId: jane.id,
          unitId: unit4b.id,
          title: "Prior order",
          description: "Water flooding",
          priority: "routine",
        });
      }
      const reloaded = {
        ...ctx,
        resident: loaded.resident,
        unit: loaded.unit,
        callerVerified: false,
        toolPolicy: "single_call_work_order" as const,
      };
      const resumed = buildTools({
        db,
        callStore: store,
        ctx: reloaded,
        log: pino({ level: "silent" }),
      });
      const first = await resumed.run("escalate_emergency", {
        summary: "Water flooding",
        category: "plumbing",
        emergency_type: "property",
        callback_number: null,
      });
      expect(first.output).toContain("confirm a callback number");
      const completed = await resumed.run("escalate_emergency", {
        summary: "Property emergency already logged",
        category: null,
        emergency_type: "property",
        callback_number: "+15551234567",
      });
      expect(completed.endCall?.reason).toBe("emergency");
      const orders = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
      expect(orders).toHaveLength(existingOrder ? 2 : 1);
      if (existingOrder)
        expect(orders.find((row) => row.title === "Prior order")).toMatchObject({
          residentId: jane.id,
          unitId: unit4b.id,
          priority: "routine",
        });
      const anonymous = orders.find((row) => row.priority === "emergency");
      expect(anonymous).toMatchObject({ residentId: null, unitId: null });
      expect(anonymous?.description).toContain("Callback number the caller gave: +15551234567");
      expect(await callRow(call.id)).toMatchObject({
        pendingEmergencyCallback: false,
        handoffData: expect.objectContaining({ callbackNumber: "+15551234567" }),
      });
    },
  );
  it("links an order logged before lookup_resident to the confirmed unit and resident", async () => {
    const { orgId, propertyId, unit4b, unit2a, jane, call, tools } = await seed();
    const [foreign] = await db
      .insert(workOrders)
      .values({ orgId, propertyId, unitId: unit2a.id, title: "Other", description: "x" })
      .returning();
    const r = await tools.run("escalate_emergency", {
      summary: "Gas smell in the kitchen of 4B.",
      category: "safety",
      emergency_type: "gas",
      callback_number: null,
    });
    expect(r.isError).toBe(false);
    const [before] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(before).toMatchObject({ unitId: null, residentId: null, priority: "emergency" });
    await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
    const [after] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(after).toMatchObject({ unitId: unit4b.id, residentId: jane.id, priority: "emergency" });
    const [other] = await db
      .select()
      .from(workOrders)
      .where(eq(workOrders.id, foreign?.id ?? ""));
    expect(other?.unitId).toBe(unit2a.id);
  });

  it("leaves the call unlinked when relinking its earlier work order fails", async () => {
    const { call, tools } = await seed();
    const escalated = await tools.run("escalate_emergency", {
      summary: "Gas smell in the kitchen of 4B.",
      category: "safety",
      emergency_type: "gas",
      callback_number: null,
    });
    expect(escalated.isError).toBe(false);
    await db.run(
      sql.raw(
        `create trigger refuse_work_order_relink before update of unit_id on work_orders begin
           select raise(abort, 'relink refused');
         end`,
      ),
    );
    let lookup: Awaited<ReturnType<typeof tools.run>> | undefined;
    try {
      lookup = await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
    } finally {
      await db.run(sql.raw("drop trigger if exists refuse_work_order_relink"));
    }
    const row = await callRow(call.id);
    expect(row?.residentId).toBeNull();
    expect(row?.unitId).toBeNull();
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order?.unitId).toBeNull();
    expect(lookup?.isError).toBe(true);
  });
});

describe("follow-up calls", () => {
  async function seedFollowUp() {
    const seeded = await seed();
    const [fan, outlet] = await db
      .insert(workOrders)
      .values([
        {
          orgId: seeded.orgId,
          propertyId: seeded.propertyId,
          unitId: seeded.unit4b.id,
          category: "hvac",
          title: "Repair bathroom exhaust fan",
          description: "Fan stopped.",
        },
        {
          orgId: seeded.orgId,
          propertyId: seeded.propertyId,
          unitId: seeded.unit2a.id,
          category: "electrical",
          title: "Outlet sparking in 2A",
          description: "sparks",
        },
      ])
      .returning();
    if (!fan || !outlet) throw new Error("seed failed");
    await seeded.tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
    return { ...seeded, fan, outlet };
  }
  const order = {
    title: "Repair bathroom exhaust fan",
    description: "Fan is broken and mildew is starting.",
    category: "hvac",
    priority: "routine",
    access_notes: null,
  };
  const toolTurn = (callId: string, toolName: string, output: string, isError = false) => ({
    id: `t-${toolName}`,
    callId,
    seq: 3,
    role: "tool" as const,
    content: output,
    lang: null,
    interrupted: false,
    toolName,
    toolInput: {},
    toolOutput: { output, isError },
    durationMs: null,
    createdAt: new Date(),
  });
  const rebuilt = (ctx: CallContext, priorToolTurns: CallTurn[]) =>
    buildTools({
      db,
      callStore: new CallStore(db),
      ctx: {
        ...ctx,
        openWorkOrdersReviewed: false,
        openWorkOrders: ctx.openWorkOrders.filter((w) => w.callId !== ctx.callId),
        priorToolTurns,
      },
      log: pino({ level: "silent" }),
    });
  const callOrders = (callId: string) =>
    db.select().from(workOrders).where(eq(workOrders.callId, callId));

  it("refuses a first create_work_order while the unit has an open request, then allows a distinct one", async () => {
    const { call, ctx, tools } = await seedFollowUp();
    const refused = await tools.run("create_work_order", order);
    expect(refused.isError).toBe(false);
    expect(refused.output).toMatch(/^Not created\./);
    expect(refused.output).toContain("Repair bathroom exhaust fan");
    expect(refused.output).toContain("add_work_order_note");
    expect(refused.output).not.toContain("Outlet");
    expect(await callOrders(call.id)).toHaveLength(0);

    const created = await tools.run("create_work_order", { ...order, title: "Fix closet door" });
    expect(created.isError).toBe(false);
    expect(await callOrders(call.id)).toHaveLength(1);
    expect(ctx.openWorkOrdersReviewed).toBe(true);
  });

  it("does not refuse after get_open_work_orders or when a rebuilt agent sees that tool turn", async () => {
    const { call, ctx, tools } = await seedFollowUp();
    const listed = await tools.run("get_open_work_orders", {});
    expect(listed.output).toContain("add_work_order_note");
    expect((await tools.run("create_work_order", order)).isError).toBe(false);
    expect(await callOrders(call.id)).toHaveLength(1);

    expect(
      (
        await rebuilt(ctx, [toolTurn(call.id, "get_open_work_orders", listed.output)]).run(
          "create_work_order",
          { ...order, title: "Second" },
        )
      ).isError,
    ).toBe(false);
    expect(await callOrders(call.id)).toHaveLength(2);
  });

  it("a rebuilt agent honors a persisted refusal but not a failed or unrelated tool row", async () => {
    const { call, ctx, tools } = await seedFollowUp();
    const refused = await tools.run("create_work_order", order);
    expect(
      (
        await rebuilt(ctx, [toolTurn(call.id, "create_work_order", refused.output)]).run(
          "create_work_order",
          order,
        )
      ).isError,
    ).toBe(false);
    expect(await callOrders(call.id)).toHaveLength(1);
    for (const prior of [
      [toolTurn(call.id, "get_open_work_orders", "The caller is not confirmed yet.", true)],
      [toolTurn(call.id, "create_work_order", "Work order x created with priority routine.")],
    ]) {
      const again = await rebuilt(ctx, prior).run("create_work_order", {
        ...order,
        title: "Third",
      });
      expect(again.output).toMatch(/^Not created\./);
    }
    expect(await callOrders(call.id)).toHaveLength(1);
  });

  it("does not let a property-wide order block creation or take a unit note", async () => {
    const { orgId, propertyId, call, ctx, tools } = await seed();
    const [shared] = await db
      .insert(workOrders)
      .values({
        orgId,
        propertyId,
        category: "other",
        title: "Elevator out",
        description: "Lobby.",
      })
      .returning();
    if (!shared) throw new Error("seed failed");
    await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
    expect(ctx.openWorkOrders.map((w) => w.id)).toContain(shared.id);
    const note = await tools.run("add_work_order_note", {
      work_order_id: shared.id,
      note: "Still out.",
    });
    expect(note.output).toMatch(/^Nothing was added: no open request with that id/);
    expect((await tools.run("create_work_order", order)).isError).toBe(false);
    expect(await callOrders(call.id)).toHaveLength(1);
  });

  it("adds a note to the caller's own open request and never to another unit's", async () => {
    const { orgId, call, fan, outlet, ctx, tools } = await seedFollowUp();
    const foreign = await tools.run("add_work_order_note", {
      work_order_id: outlet.id,
      note: "Mildew is starting.",
    });
    expect(foreign.isError).toBe(true);
    expect(foreign.output).toMatch(/^Nothing was added/);
    const [untouched] = await db.select().from(workOrders).where(eq(workOrders.id, outlet.id));
    expect(untouched?.description).toBe("sparks");

    const added = await tools.run("add_work_order_note", {
      work_order_id: fan.id,
      note: "Mildew is starting.",
    });
    expect(added.isError).toBe(false);
    expect(added.output).toContain("No new work order was created");
    const [noted] = await db.select().from(workOrders).where(eq(workOrders.id, fan.id));
    expect(noted?.description).toMatch(
      /^Fan stopped\.\n\nCaller note \(.+\): Mildew is starting\.$/,
    );
    expect(await db.select().from(workOrderNotes)).toMatchObject([
      { orgId, workOrderId: fan.id, callId: call.id, body: "Mildew is starting." },
    ]);
    expect(await callOrders(call.id)).toHaveLength(0);
    expect(ctx.openWorkOrdersReviewed).toBe(true);
  });

  it("writes no note when a reviewed order has since moved to another unit", async () => {
    const { fan, outlet, tools } = await seedFollowUp();
    await tools.run("get_open_work_orders", {});
    await db.update(workOrders).set({ unitId: outlet.unitId }).where(eq(workOrders.id, fan.id));
    const moved = await tools.run("add_work_order_note", {
      work_order_id: fan.id,
      note: "Mildew is starting.",
    });
    expect(moved.isError).toBe(true);
    expect(await db.select().from(workOrderNotes)).toHaveLength(0);
    const [untouched] = await db.select().from(workOrders).where(eq(workOrders.id, fan.id));
    expect(untouched?.description).toBe("Fan stopped.");
  });

  it("reloads reviewed unit orders on a cache miss without permitting another unit", async () => {
    const { fan, outlet, ctx, tools } = await seedFollowUp();
    await tools.run("get_open_work_orders", {});
    ctx.openWorkOrders = [];
    expect(
      (await tools.run("add_work_order_note", { work_order_id: fan.id, note: "New detail" }))
        .isError,
    ).toBe(false);
    ctx.openWorkOrders = [];
    expect(
      (await tools.run("add_work_order_note", { work_order_id: outlet.id, note: "Forbidden" }))
        .isError,
    ).toBe(true);
    expect(await db.select().from(workOrderNotes)).toHaveLength(1);
  });

  it("records a follow-up callback on the noted request, also after a rebuild, instead of a new order", async () => {
    const { call, fan, ctx, tools } = await seedFollowUp();
    await tools.run("add_work_order_note", { work_order_id: fan.id, note: "Mildew is starting." });
    const base: CallContext = { ...ctx };
    delete base.notedWorkOrderId;
    const fresh = rebuilt(base, [
      {
        ...toolTurn(call.id, "add_work_order_note", "Note added"),
        toolInput: { work_order_id: fan.id },
      },
    ]);
    for (const run of [tools, fresh]) {
      const r = await run.run("end_call", {
        reason: "callback",
        farewell: "Bye.",
        summary: "Call before coming, after noon.",
      });
      expect(r.endCall?.handoffData.workOrderId).toBe(fan.id);
    }
    expect(await callOrders(call.id)).toHaveLength(0);
    const [noted] = await db.select().from(workOrders).where(eq(workOrders.id, fan.id));
    expect(noted?.description).toContain("Callback requested: Call before coming, after noon.");
  });

  it("adds nothing to a request that closed during the call", async () => {
    const { fan, tools } = await seedFollowUp();
    await db.update(workOrders).set({ status: "resolved" }).where(eq(workOrders.id, fan.id));
    const r = await tools.run("add_work_order_note", { work_order_id: fan.id, note: "More." });
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/^Nothing was added/);
    expect(await db.select().from(workOrderNotes)).toHaveLength(0);
  });
});

describe("emergency with identity stated earlier in the call", () => {
  const flooding = {
    summary: "Water flooding the kitchen floor",
    category: "plumbing",
    emergency_type: "property",
    callback_number: null,
  };

  it("links a property emergency to the resident the caller named, after logging it", async () => {
    const { call, ctx, tools, unit4b, jane } = await seed();
    const result = await tools.run("escalate_emergency", {
      ...flooding,
      caller_name: "Jane Doe",
      caller_unit: "4B",
    });
    expect(result.isError).toBe(false);
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order).toMatchObject({ unitId: unit4b.id, residentId: jane.id, priority: "emergency" });
    expect(order?.description).toContain("Identity verified from the caller-stated name and unit.");
    expect(order?.description).not.toContain("Identity unverified");
    expect(order?.description).not.toContain("Unverified caller-stated");
    const row = await callRow(call.id);
    expect(row?.lookupAttempts).toBe(1);
    expect(row?.handoffData?.summary).toBe(order?.description);
    expect(ctx.callerVerified).toBe(true);
  });

  it("fills in the name and unit the session already holds when the model leaves them null", async () => {
    const { call, tools } = await seed();
    await tools.run("lookup_resident", { name: "Robert", unit_label: "101" });
    await tools.run("escalate_emergency", { ...flooding, caller_name: null, caller_unit: null });
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order?.unitId).toBeNull();
    expect(order?.description).toContain("Identity unverified.");
    expect(order?.description).toContain("Unverified caller-stated name: Robert");
    expect(order?.description).toContain("Unverified caller-stated unit: 101");
    expect((await callRow(call.id))?.lookupAttempts).toBe(1);
  });

  it("keeps the emergency logged and unverified when no resident matches", async () => {
    const { call, ctx, tools } = await seed();
    const result = await tools.run("escalate_emergency", {
      ...flooding,
      caller_name: "Robert",
      caller_unit: "101",
    });
    expect(result.isError).toBe(false);
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order).toMatchObject({ unitId: null, residentId: null, priority: "emergency" });
    expect(order?.description).toContain("Identity unverified.");
    expect(order?.description).toContain("Unverified caller-stated unit: 101");
    expect((await callRow(call.id))?.lookupAttempts).toBe(1);
    expect(ctx.callerVerified).toBe(false);
  });

  it("does not wait past its limit for a slow resident lookup", async () => {
    const { call, tools, store } = await seed();
    vi.spyOn(store, "authorizeIdentity").mockReturnValue(new Promise<boolean>(() => {}));
    const startedAt = performance.now();
    const result = await tools.run("escalate_emergency", {
      ...flooding,
      caller_name: "Jane Doe",
      caller_unit: "4B",
    });
    expect(performance.now() - startedAt).toBeLessThan(EMERGENCY_LOOKUP_WAIT_MS + 500);
    expect(result.isError).toBe(false);
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order).toMatchObject({ unitId: null, priority: "emergency" });
    expect(order?.description).toContain("Identity unverified.");
  });

  it("records the number as given, not confirmed, and leaves other questions to the office", async () => {
    const { call, ctx, tools } = await seed();
    ctx.property = { ...ctx.property, emergencyContactPhone: null };
    const logged = await tools.run("escalate_emergency", flooding);
    expect(logged.output).toContain(
      "say in one short clause that the office will follow up on other questions",
    );
    expect(logged.output).toContain("Never offer or promise to help with it later in this call.");
    await tools.run("escalate_emergency", { ...flooding, callback_number: "+15555550123" });
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(order?.description).toContain("Callback number the caller gave: +15555550123");
    expect(order?.description).not.toMatch(/confirmed/i);
  });
});
