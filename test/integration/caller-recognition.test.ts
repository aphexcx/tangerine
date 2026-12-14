import { eq, sql } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { callOpeningMessage } from "../../src/agent/prompts.js";
import { buildTools } from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import {
  calls,
  externalIds,
  organizations,
  pmsConnections,
  properties,
  residentPhones,
  residents,
  units,
  workOrders,
} from "../../src/db/schema.js";
import { createDocument } from "../../src/documents/ingest.js";
import { recognizeCaller } from "../../src/integrations/pms/recognition.js";
import { createMetrics } from "../../src/metrics.js";
import { installOtelMetrics } from "../fakes/otel-metrics.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const MARCUS_PHONE = "+18435550106";
const OPEN_TITLE = "Repair bathroom exhaust fan";

async function seed(mode: "off" | "greet_first_name" = "greet_first_name") {
  const { orgId, propertyId } = await seedOrg(db);
  await db
    .update(organizations)
    .set({ callerRecognition: mode })
    .where(eq(organizations.id, orgId));
  const [unit5d, unit4a] = await db
    .insert(units)
    .values([
      { propertyId, label: "5D" },
      { propertyId, label: "4A" },
    ])
    .returning();
  if (!unit5d || !unit4a) throw new Error("no units");
  const [marcus, grace] = await db
    .insert(residents)
    .values([
      { orgId, unitId: unit5d.id, name: "Marcus Bell", firstName: "Marcus", phone: MARCUS_PHONE },
      { orgId, unitId: unit4a.id, name: "Grace Kim", firstName: "Grace", phone: "+18435550104" },
    ])
    .returning();
  if (!marcus || !grace) throw new Error("no residents");
  const [order] = await db
    .insert(workOrders)
    .values({
      orgId,
      propertyId,
      unitId: unit5d.id,
      residentId: marcus.id,
      title: OPEN_TITLE,
      description: "The fan in the bathroom rattles and does not clear steam.",
    })
    .returning();
  if (!order) throw new Error("no work order");
  const recognize = (fromNumber = MARCUS_PHONE, dialed = propertyId) =>
    recognizeCaller(db, { orgId, propertyId: dialed, fromNumber });
  return { orgId, propertyId, unit5d, unit4a, marcus, grace, order, recognize };
}

async function secondProperty(orgId: string) {
  const [property] = await db
    .insert(properties)
    .values({ orgId, name: "Oak Ridge", address: "7 Oak Rd", phoneNumber: "+15550001001" })
    .returning();
  if (!property) throw new Error("no property");
  const [unit] = await db.insert(units).values({ propertyId: property.id, label: "7" }).returning();
  if (!unit) throw new Error("no unit");
  return { property, unit };
}

async function mirror(
  orgId: string,
  residentId: string,
  lastSyncedAt: Date | null,
  status = "active",
) {
  const [connection] = await db
    .insert(pmsConnections)
    .values({
      orgId,
      kind: "rentvine",
      accountRef: "maple",
      status: status as "active",
      lastSyncedAt,
    })
    .returning();
  if (!connection) throw new Error("no connection");
  await db.insert(externalIds).values({
    orgId,
    connectionId: connection.id,
    entity: "resident",
    localId: residentId,
    externalId: "1:1",
    contentHash: "hash",
  });
  return connection;
}

describe("recognizeCaller", () => {
  it("recognizes exactly one resident with a unit at the dialed property, and only when the org opted in", async () => {
    const on = await seed();
    expect(await on.recognize()).toEqual({
      tier: "recognized",
      residentId: on.marcus.id,
      unitId: on.unit5d.id,
      firstName: "Marcus",
    });
    expect(await on.recognize("(843) 555-0106")).toMatchObject({ tier: "recognized" });
    expect(await on.recognize("+18435550199")).toEqual({ tier: "anonymous", reason: "no_match" });
    expect(await on.recognize("anonymous")).toEqual({
      tier: "anonymous",
      reason: "invalid_number",
    });
    await truncateAll(db);
    const off = await seed("off");
    expect(await off.recognize()).toEqual({ tier: "anonymous", reason: "disabled" });
  });

  it("never greets a shared number: a household line, two units, or two properties", async () => {
    const s = await seed();
    const [household] = await db
      .insert(residents)
      .values({
        orgId: s.orgId,
        unitId: s.unit5d.id,
        name: "Nia Bell",
        firstName: "Nia",
        phone: MARCUS_PHONE,
      })
      .returning();
    expect(await s.recognize()).toEqual({ tier: "anonymous", reason: "shared" });
    if (!household) throw new Error("no resident");
    await db.update(residents).set({ unitId: s.unit4a.id }).where(eq(residents.id, household.id));
    expect(await s.recognize()).toEqual({ tier: "anonymous", reason: "shared" });
    const oak = await secondProperty(s.orgId);
    await db.update(residents).set({ unitId: oak.unit.id }).where(eq(residents.id, household.id));
    expect(await s.recognize()).toEqual({ tier: "anonymous", reason: "shared" });
    expect(await s.recognize(MARCUS_PHONE, oak.property.id)).toEqual({
      tier: "anonymous",
      reason: "shared",
    });
  });

  it("counts the number org-wide before the property and phone type filters", async () => {
    const s = await seed();
    const oak = await secondProperty(s.orgId);
    expect(await s.recognize(MARCUS_PHONE, oak.property.id)).toEqual({
      tier: "anonymous",
      reason: "other_property",
    });
    const [colleague] = await db
      .insert(residents)
      .values({ orgId: s.orgId, unitId: oak.unit.id, name: "Ivo Petrov", firstName: "Ivo" })
      .returning();
    if (!colleague) throw new Error("no resident");
    await db.insert(residentPhones).values({
      orgId: s.orgId,
      residentId: colleague.id,
      e164: MARCUS_PHONE,
      type: "work",
      source: "additional",
    });
    expect(await s.recognize()).toEqual({ tier: "anonymous", reason: "shared" });
  });

  it("counts a suppressed mobile number as a shared match before checking suppression", async () => {
    const s = await seed();
    expect(await s.recognize()).toMatchObject({ tier: "recognized", residentId: s.marcus.id });
    await db.insert(residentPhones).values({
      orgId: s.orgId,
      residentId: s.grace.id,
      e164: MARCUS_PHONE,
      type: "mobile",
      source: "additional",
      recognitionSuppressedAt: new Date(),
    });
    expect(await s.recognize()).toEqual({ tier: "anonymous", reason: "shared" });
  });

  it("never recognizes from a work phone, a suppressed phone, a resident without a unit or without a first name", async () => {
    const s = await seed();
    const phone = eq(residentPhones.residentId, s.marcus.id);
    await db.update(residentPhones).set({ type: "work" }).where(phone);
    expect(await s.recognize()).toEqual({ tier: "anonymous", reason: "work_phone" });
    await db
      .update(residentPhones)
      .set({ type: "mobile", recognitionSuppressedAt: new Date() })
      .where(phone);
    expect(await s.recognize()).toEqual({ tier: "anonymous", reason: "suppressed" });
    await db.update(residentPhones).set({ recognitionSuppressedAt: null }).where(phone);
    expect(await s.recognize()).toMatchObject({ tier: "recognized" });

    for (const firstName of [null, "J.R.", "Mary Ann", "Marcus2", "x".repeat(31)]) {
      await db.update(residents).set({ firstName }).where(eq(residents.id, s.marcus.id));
      expect(await s.recognize()).toEqual({ tier: "anonymous", reason: "no_first_name" });
    }
    await db
      .update(residents)
      .set({ firstName: "O'Brien-Ng", unitId: null })
      .where(eq(residents.id, s.marcus.id));
    expect(await s.recognize()).toEqual({ tier: "anonymous", reason: "no_match" });
    await db.update(residents).set({ unitId: s.unit5d.id }).where(eq(residents.id, s.marcus.id));
    expect(await s.recognize()).toMatchObject({ tier: "recognized", firstName: "O'Brien-Ng" });
  });

  it("lets a detached former resident share the number without blocking the current one", async () => {
    const s = await seed();
    await db.insert(residents).values({
      orgId: s.orgId,
      unitId: null,
      name: "Old Tenant",
      firstName: "Old",
      phone: MARCUS_PHONE,
    });
    expect(await s.recognize()).toMatchObject({ tier: "recognized", residentId: s.marcus.id });
  });

  it("requires a fresh, connected mirror for a PMS-mapped resident and none for a local one", async () => {
    const s = await seed();
    const hours = (n: number) => new Date(Date.now() - n * 3_600_000);
    const stale = await mirror(s.orgId, s.marcus.id, hours(25));
    expect(await s.recognize()).toEqual({ tier: "anonymous", reason: "stale" });
    await db
      .update(pmsConnections)
      .set({ lastSyncedAt: null })
      .where(eq(pmsConnections.id, stale.id));
    expect(await s.recognize()).toEqual({ tier: "anonymous", reason: "stale" });
    await db
      .update(pmsConnections)
      .set({ lastSyncedAt: hours(1) })
      .where(eq(pmsConnections.id, stale.id));
    expect(await s.recognize()).toMatchObject({ tier: "recognized" });
    await db
      .update(pmsConnections)
      .set({ status: "disconnected" })
      .where(eq(pmsConnections.id, stale.id));
    expect(await s.recognize()).toEqual({ tier: "anonymous", reason: "stale" });
    await mirror(s.orgId, s.marcus.id, hours(1));
    expect(await s.recognize()).toMatchObject({ tier: "recognized" });
    await truncateAll(db);
    const gone = await seed();
    const connection = await mirror(gone.orgId, gone.marcus.id, hours(30));
    await db
      .update(externalIds)
      .set({ goneAt: new Date() })
      .where(eq(externalIds.connectionId, connection.id));
    expect(await gone.recognize()).toMatchObject({ tier: "recognized" });
  });

  it("falls back to anonymous within the deadline when the lookup is blocked", async () => {
    const s = await seed();
    const lookup = vi
      .spyOn(db, "values")
      .mockImplementation((() => new Promise(() => undefined)) as unknown as typeof db.values);
    try {
      const startedAt = performance.now();
      const result = await s.recognize();
      const elapsed = performance.now() - startedAt;
      expect(result).toEqual({ tier: "anonymous", reason: "timeout" });
      expect(elapsed).toBeLessThan(500);
    } finally {
      lookup.mockRestore();
    }
    expect(await s.recognize()).toMatchObject({ tier: "recognized" });
  });

  it("counts each new call's decision once and times every lookup", async () => {
    const s = await seed();
    const otel = installOtelMetrics();
    const store = new CallStore(db, createMetrics(otel.meter));
    const retell = (providerCallId: string, fromNumber: string) =>
      store.createRetellInbound({
        orgId: s.orgId,
        propertyId: s.propertyId,
        providerCallId,
        fromNumber,
        toNumber: "+15550002000",
        startedAt: new Date(),
      });
    await Promise.all([retell("call_a", MARCUS_PHONE), retell("call_a", MARCUS_PHONE)]);
    await retell("call_b", "+18435550199");
    await retell("call_b", "+18435550199");
    const decisions = await otel.points("tangerine.caller.recognition");
    expect(decisions).toHaveLength(2);
    expect(
      await otel.counter("tangerine.caller.recognition", { tier: "recognized", reason: "none" }),
    ).toBe(1);
    expect(
      await otel.counter("tangerine.caller.recognition", { tier: "anonymous", reason: "no_match" }),
    ).toBe(1);
    expect(await otel.histogramCount("tangerine.caller.lookup.duration")).toBeGreaterThanOrEqual(2);
    expect(await otel.histogramCount("tangerine.caller.lookup.duration")).toBeLessThanOrEqual(3);
  });
  it("decides from two index lookups and never calls out to a PMS", async () => {
    const s = await seed();
    const fetchSpy = vi.fn<typeof fetch>(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchSpy);
    const statements: Parameters<typeof db.values>[0][] = [];
    const values = db.values.bind(db);
    const spy = vi.spyOn(db, "values").mockImplementation(((
      query: Parameters<typeof db.values>[0],
    ) => {
      statements.push(query);
      return values(query);
    }) as typeof db.values);
    try {
      expect(await s.recognize()).toMatchObject({ tier: "recognized" });
    } finally {
      spy.mockRestore();
      vi.unstubAllGlobals();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(statements).toHaveLength(2);
    const plans: string[][] = [];
    for (const statement of statements) {
      const rows = await db.values<[number, number, number, string]>(
        sql`explain query plan ${statement}`,
      );
      plans.push(rows.map((row) => row[3]));
    }
    expect(plans.flat().filter((step) => /^SCAN (?!m$)/.test(step))).toEqual([]);
    expect(plans[1]).toContain(
      "SEARCH p USING INDEX resident_phones_org_e164_idx (org_id=? AND e164=?)",
    );
  });
});

describe("CallStore recognition and attribution", () => {
  it("stores the decision on the first insert and reuses it on a Twilio retry and in loadContext", async () => {
    const s = await seed();
    const otel = installOtelMetrics();
    const store = new CallStore(db, createMetrics(otel.meter));
    const input = {
      orgId: s.orgId,
      propertyId: s.propertyId,
      twilioCallSid: "CA-recognized",
      fromNumber: MARCUS_PHONE,
      toNumber: "+15550001000",
    };
    const first = await store.createInbound(input);
    expect(first.inserted).toBe(true);
    expect(first.recognition).toMatchObject({ tier: "recognized", firstName: "Marcus" });
    expect(first.recognizedResidentId).toBe(s.marcus.id);
    expect(first.residentId).toBe(s.marcus.id);
    expect(first.unitId).toBe(s.unit5d.id);

    await db
      .update(organizations)
      .set({ callerRecognition: "off" })
      .where(eq(organizations.id, s.orgId));
    const retry = await store.createInbound(input);
    expect(retry.inserted).toBe(false);
    expect(retry.recognition).toEqual(first.recognition);
    expect((await store.loadContext(first.id))?.recognition).toEqual(first.recognition);
    const decisions = await otel.points("tangerine.caller.recognition");
    expect(decisions.reduce((n, point) => n + point.value, 0)).toBe(1);

    await db.update(calls).set({ recognitionRejected: true }).where(eq(calls.id, first.id));
    expect((await store.loadContext(first.id))?.recognition).toEqual({
      tier: "anonymous",
      reason: "rejected",
    });
  });

  it("attributes a Twilio call only when exactly one resident of the org has the number", async () => {
    const s = await seed("off");
    const store = new CallStore(db);
    const single = await store.createInbound({
      orgId: s.orgId,
      propertyId: s.propertyId,
      twilioCallSid: "CA-single",
      fromNumber: MARCUS_PHONE,
      toNumber: "+15550001000",
    });
    expect(single.recognition).toEqual({ tier: "anonymous", reason: "disabled" });
    expect([single.residentId, single.unitId, single.recognizedResidentId]).toEqual([
      s.marcus.id,
      s.unit5d.id,
      null,
    ]);
    await db
      .update(organizations)
      .set({ callerRecognition: "greet_first_name" })
      .where(eq(organizations.id, s.orgId));
    await db.insert(residents).values({
      orgId: s.orgId,
      unitId: s.unit5d.id,
      name: "Nia Bell",
      firstName: "Nia",
      phone: MARCUS_PHONE,
    });
    const shared = await store.createInbound({
      orgId: s.orgId,
      propertyId: s.propertyId,
      twilioCallSid: "CA-shared",
      fromNumber: MARCUS_PHONE,
      toNumber: "+15550001000",
    });
    expect(shared.recognition).toEqual({ tier: "anonymous", reason: "shared" });
    expect([shared.residentId, shared.unitId, shared.recognizedResidentId]).toEqual([
      null,
      null,
      null,
    ]);
  });

  it("stops greeting a recognized resident on a reconnect once they lose their unit", async () => {
    const s = await seed();
    const store = new CallStore(db);
    const input = {
      orgId: s.orgId,
      propertyId: s.propertyId,
      twilioCallSid: "CA-moved-out",
      fromNumber: MARCUS_PHONE,
      toNumber: "+15550001000",
    };
    const first = await store.createInbound(input);
    expect(first.recognition).toMatchObject({ tier: "recognized", firstName: "Marcus" });
    await db.update(residents).set({ unitId: null }).where(eq(residents.id, s.marcus.id));
    const retry = await store.createInbound(input);
    expect(retry.inserted).toBe(false);
    expect(retry.recognition).toEqual({ tier: "anonymous", reason: "not_recognized" });
    expect((await store.loadContext(first.id))?.recognition).toEqual(retry.recognition);
  });

  it("records a recognized Retell call without attributing it to anyone", async () => {
    const s = await seed();
    const store = new CallStore(db);
    const input = {
      orgId: s.orgId,
      propertyId: s.propertyId,
      providerCallId: "call_recognized",
      fromNumber: MARCUS_PHONE,
      toNumber: "+15550002000",
      startedAt: new Date(),
    };
    const call = await store.createRetellInbound(input);
    expect(call.recognition).toMatchObject({ tier: "recognized", residentId: s.marcus.id });
    expect([call.recognizedResidentId, call.residentId, call.unitId]).toEqual([
      s.marcus.id,
      null,
      null,
    ]);
    await db.update(residents).set({ firstName: null }).where(eq(residents.id, s.marcus.id));
    const again = await store.createRetellInbound(input);
    expect(again.inserted).toBe(false);
    expect(again.recognition).toEqual({ tier: "anonymous", reason: "not_recognized" });
  });
});

async function recognizedCall() {
  const s = await seed();
  await createDocument(db, {
    orgId: s.orgId,
    propertyId: s.propertyId,
    title: "Maintenance policy",
    kind: "policy",
    content:
      "The landlord repairs bathroom fans, plumbing and heating. Tenants replace light bulbs.",
  });
  const store = new CallStore(db);
  const call = await store.createInbound({
    orgId: s.orgId,
    propertyId: s.propertyId,
    twilioCallSid: "CA-spoof",
    fromNumber: MARCUS_PHONE,
    toNumber: "+15550001000",
  });
  const loaded = await store.loadContext(call.id);
  if (!loaded) throw new Error("no context");
  const ctx: CallContext = {
    callId: call.id,
    identityEpoch: call.identityEpoch ?? undefined,
    callSid: "CA-spoof",
    orgId: s.orgId,
    property: loaded.property,
    resident: loaded.resident,
    unit: loaded.unit,
    openWorkOrders: loaded.openWorkOrders,
    recognition: loaded.recognition,
    channel: "voice",
    profile: profileFor("voice"),
    callerVerified: false,
    priorTurns: [],
    fromNumber: call.fromNumber,
    startedAt: call.startedAt,
  };
  const tools = buildTools({ db, callStore: store, ctx, log: pino({ level: "silent" }) });
  return { ...s, store, call, ctx, tools };
}

const discloses = (text: string) =>
  /Bell|\b5\s?D\b|exhaust|Repair bathroom/i.test(
    text.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>"),
  );

describe("a recognized caller who cannot state the unit learns nothing", () => {
  it("keeps the last name, unit and requests out of the opening message and every tool output", async () => {
    const { ctx, tools, order } = await recognizedCall();
    expect(ctx.recognition).toMatchObject({ tier: "recognized", firstName: "Marcus" });
    expect(ctx.unit?.label).toBe("5D");
    expect(ctx.openWorkOrders.map((w) => w.title)).toEqual([OPEN_TITLE]);

    const opening = callOpeningMessage(ctx);
    expect(opening).toContain("The greeting asked whether the caller is Marcus");
    expect(opening).toContain("call reject_caller_recognition");
    expect(discloses(opening)).toBe(false);

    const outputs: string[] = [];
    for (const [name, input] of [
      ["lookup_resident", { name: "Marcus", unit_label: "2B" }],
      ["lookup_resident", { name: "Marcus", unit_label: "4A" }],
      ["lookup_resident", { name: "Marcus", unit_label: "5" }],
      ["get_open_work_orders", {}],
      ["add_work_order_note", { work_order_id: order.id, note: "It is louder now." }],
      ["search_documents", { query: "bathroom fan repair" }],
      [
        "create_work_order",
        {
          title: "Check bathroom fan",
          description: "Caller says a fan is noisy.",
          category: "electrical",
          priority: "routine",
          access_notes: null,
        },
      ],
      [
        "end_call",
        {
          reason: "callback",
          farewell: "Goodbye.",
          summary: "Wants a call back.",
          callback_for: "repair",
        },
      ],
    ] as const) {
      const run = await tools.run(name, input);
      outputs.push(run.output);
    }
    expect(outputs.filter(discloses)).toEqual([]);
    expect(outputs[0]).toMatch(/^No single resident matched/);
    expect(outputs[1]).toMatch(/^No single resident matched/);
    expect(outputs[3]).toMatch(/not confirmed/);
    expect(outputs[4]).toMatch(/^Nothing was added/);
    expect(ctx.callerVerified).toBe(false);
    const [row] = await db.select().from(calls).where(eq(calls.id, ctx.callId));
    expect(row?.residentId).toBe(ctx.resident?.id);
    const notes = await db.select().from(workOrders).where(eq(workOrders.id, order.id));
    expect(notes[0]?.description).not.toContain("louder");
  });

  it("clears the caller-ID attribution from this call's orders when the caller says no", async () => {
    const { ctx, tools, marcus, unit5d, orgId, propertyId } = await recognizedCall();
    const [order] = await db
      .insert(workOrders)
      .values({
        orgId,
        propertyId,
        callId: ctx.callId,
        unitId: unit5d.id,
        residentId: marcus.id,
        title: "By caller ID",
        description: "Filed under the caller ID match.",
      })
      .returning();
    expect((await tools.run("reject_caller_recognition", {})).isError).toBe(false);
    const [after] = await db
      .select()
      .from(workOrders)
      .where(eq(workOrders.id, order?.id ?? ""));
    expect([after?.residentId, after?.unitId]).toEqual([null, null]);
  });

  it("answers a no with the standard ask, undoes the attribution and suppresses the greeting for that number", async () => {
    const { ctx, tools, store, marcus, orgId, propertyId } = await recognizedCall();
    const created = await tools.run("create_work_order", {
      title: "Fix leaking faucet",
      description: "The kitchen faucet leaks.",
      category: "plumbing",
      priority: "routine",
      access_notes: null,
    });
    expect(created.isError).toBe(false);
    const [before] = await db.select().from(workOrders).where(eq(workOrders.callId, ctx.callId));
    expect([before?.residentId, before?.unitId]).toEqual([null, null]);

    const rejected = await tools.run("reject_caller_recognition", {});
    expect(rejected).toEqual({
      output: "Ask for their name and unit. Never mention the name again.",
      isError: false,
    });
    expect(ctx.recognition).toEqual({ tier: "anonymous", reason: "rejected" });
    expect([ctx.resident, ctx.unit]).toEqual([null, null]);
    const [row] = await db.select().from(calls).where(eq(calls.id, ctx.callId));
    expect(row).toMatchObject({ recognitionRejected: true, residentId: null, unitId: null });
    const [after] = await db.select().from(workOrders).where(eq(workOrders.callId, ctx.callId));
    expect([after?.residentId, after?.unitId]).toEqual([null, null]);
    const [phone] = await db
      .select()
      .from(residentPhones)
      .where(eq(residentPhones.residentId, marcus.id));
    expect(phone?.recognitionSuppressedAt).toBeInstanceOf(Date);
    expect(callOpeningMessage(ctx)).not.toContain("Marcus");
    expect((await store.loadContext(ctx.callId))?.recognition).toEqual({
      tier: "anonymous",
      reason: "rejected",
    });

    const again = await tools.run("reject_caller_recognition", {});
    expect(again.isError).toBe(true);
    for (const output of [rejected.output, again.output]) {
      expect(output).not.toMatch(/Marcus|Bell|5D|on file|record|number/i);
    }
    const next = await recognizeCaller(db, { orgId, propertyId, fromNumber: MARCUS_PHONE });
    expect(next).toEqual({ tier: "anonymous", reason: "suppressed" });
  });

  it("refuses to undo recognition once lookup_resident confirmed the caller", async () => {
    const { ctx, tools } = await recognizedCall();
    const confirmed = await tools.run("lookup_resident", { name: "Marcus", unit_label: "5 D" });
    expect(confirmed.output).toBe("Caller confirmed for unit 5D. The call is now linked.");
    const rejected = await tools.run("reject_caller_recognition", {});
    expect(rejected.isError).toBe(true);
    const [row] = await db.select().from(calls).where(eq(calls.id, ctx.callId));
    expect(row?.recognitionRejected).toBe(false);
    expect(
      await db
        .select()
        .from(residentPhones)
        .where(sql`${residentPhones.recognitionSuppressedAt} is not null`),
    ).toEqual([]);
  });

  it("moves only this call's unit-less and caller-ID orders to the confirmed resident", async () => {
    const { ctx, tools, grace, marcus, unit4a, unit5d, orgId, propertyId } = await recognizedCall();
    const inserted = await db
      .insert(workOrders)
      .values([
        {
          orgId,
          propertyId,
          callId: ctx.callId,
          unitId: unit5d.id,
          residentId: marcus.id,
          title: "By caller ID",
          description: "Filed under the caller ID match.",
        },
        {
          orgId,
          propertyId,
          callId: ctx.callId,
          unitId: null,
          residentId: null,
          title: "No unit",
          description: "Filed before any unit was known.",
        },
        {
          orgId,
          propertyId,
          callId: ctx.callId,
          unitId: unit5d.id,
          residentId: null,
          title: "Unit only",
          description: "Filed for the unit alone.",
        },
      ])
      .returning();
    const confirmed = await tools.run("lookup_resident", { name: "Grace Kim", unit_label: "4A" });
    expect(confirmed.output).toBe("Caller confirmed for unit 4A. The call is now linked.");
    const after = await db.select().from(workOrders).where(eq(workOrders.callId, ctx.callId));
    expect(
      inserted.map((row) => {
        const now = after.find((item) => item.id === row.id);
        return [row.title, now?.residentId ?? null, now?.unitId ?? null];
      }),
    ).toEqual([
      ["By caller ID", grace.id, unit4a.id],
      ["No unit", grace.id, unit4a.id],
      ["Unit only", null, unit5d.id],
    ]);
  });

  it("moves orders attributed by caller ID to the resident the caller turns out to be", async () => {
    const { ctx, tools, grace, unit4a } = await recognizedCall();
    await tools.run("create_work_order", {
      title: "Fix leaking faucet",
      description: "The kitchen faucet leaks.",
      category: "plumbing",
      priority: "routine",
      access_notes: null,
    });
    const confirmed = await tools.run("lookup_resident", { name: "Grace Kim", unit_label: "4A" });
    expect(confirmed.output).toBe("Caller confirmed for unit 4A. The call is now linked.");
    const [order] = await db.select().from(workOrders).where(eq(workOrders.callId, ctx.callId));
    expect([order?.residentId, order?.unitId]).toEqual([grace.id, unit4a.id]);
  });
});
