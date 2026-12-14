import { and, eq } from "drizzle-orm";
import { getExampleNumber } from "libphonenumber-js/max";
import examples from "libphonenumber-js/mobile/examples";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallStore } from "../../src/calls/store.js";
import {
  callEmergencyIntents,
  calls,
  callWorkflows,
  events,
  properties,
  webhookDeliveries,
  webhookEndpoints,
  workOrders,
} from "../../src/db/schema.js";
import { resolveLineSnapshot } from "../../src/lines/config.js";
import { transitionWorkflow } from "../../src/lines/workflow-state.js";
import { workOrderToJson } from "../../src/storage/serialize.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const store = new CallStore(db);
beforeEach(async () => {
  await truncateAll(db);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-03-10T15:00:00Z"));
});
afterEach(() => vi.useRealTimers());
afterAll(() => sqlite.close());

describe("routing call state", () => {
  it("selects a department after the tours workflow", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const number = getExampleNumber("US", examples)?.number;
    if (!number) throw new Error("Missing example number");
    const base = resolveLineSnapshot(undefined, propertyId).revision;
    const snapshot = {
      kind: "configured" as const,
      revision: {
        ...base,
        routing: { departments: [{ id: "leasing", label: "Leasing office", number }] },
        workflows: [
          ...base.workflows,
          {
            id: "tours",
            kind: "builtin" as const,
            builtinId: "tours" as const,
            version: 1 as const,
            enabled: true,
            identification: "not_needed" as const,
            collectionIds: [],
          },
          {
            id: "leasing-route",
            kind: "custom" as const,
            enabled: true,
            name: "Leasing",
            appliesWhen: "The caller asks for leasing",
            collectionIds: [],
            details: [],
            identification: "not_needed" as const,
            outcome: "transfer" as const,
            departmentId: "leasing",
          },
        ],
      },
    };
    const call = await store.createRetellInbound({
      orgId,
      propertyId,
      providerCallId: "tour-routing",
      fromNumber: "+15555550101",
      toNumber: "+15555550102",
      startedAt: new Date(),
      lineSnapshot: snapshot,
    });
    if (!call.identityEpoch) throw new Error("Missing identity epoch");
    await db.insert(callWorkflows).values({ callId: call.id, workflowId: "tours" });
    const transitioned = await transitionWorkflow(db, {
      callId: call.id,
      orgId,
      propertyId,
      expectedEpoch: call.identityEpoch,
      workflowId: "leasing-route",
      allowedCollectionIds: new Set(),
      retellTranscript: [{ role: "user", content: "Connect me to leasing" }],
    });
    expect(transitioned.workflowId).toBe("leasing-route");
    expect(
      await store.routingDecision(call.id, [
        { role: "user", content: "Connect me to leasing" },
        { role: "agent", content: "Would you like me to connect you to Leasing office?" },
        { role: "user", content: "Yes" },
      ]),
    ).toMatchObject({ department: { id: "leasing" } });
  });
  it("uses the pinned workflow and hours, refuses loops, and records a returned transfer", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const number = getExampleNumber("US", examples)?.number;
    if (!number) throw new Error("Missing example number");
    const hours = {
      monday: [],
      tuesday: [{ open: "09:00", close: "17:00" }],
      wednesday: [],
      thursday: [],
      friday: [],
      saturday: [],
      sunday: [],
      closures: [],
    };
    const base = resolveLineSnapshot(undefined, propertyId).revision;
    const revision = {
      ...base,
      routing: {
        departments: [{ id: "leasing", label: "Leasing office", number, officeHours: hours }],
      },
      workflows: [
        ...base.workflows,
        {
          id: "leasing-route",
          kind: "custom" as const,
          enabled: true,
          name: "Leasing",
          appliesWhen: "The caller asks for leasing",
          collectionIds: [],
          details: [],
          identification: "not_needed" as const,
          outcome: "transfer" as const,
          departmentId: "leasing",
        },
      ],
    };
    const snapshot = { kind: "configured" as const, revision };
    const call = await store.createRetellInbound({
      orgId,
      propertyId,
      providerCallId: "routing-test",
      fromNumber: "+15555550101",
      toNumber: "+15555550102",
      startedAt: new Date(),
      lineSnapshot: snapshot,
    });
    if (!call.identityEpoch) throw new Error("Missing identity epoch");
    await db.insert(callWorkflows).values({ callId: call.id, workflowId: "leasing-route" });
    const transcript = [
      { role: "agent" as const, content: "Would you like me to connect you to Leasing office?" },
      { role: "user" as const, content: "Yes." },
    ];
    expect(await store.routingDecision(call.id, transcript)).toMatchObject({
      open: true,
      department: { id: "leasing" },
    });
    expect(
      await store.routingDecision(call.id, [
        { role: "agent", content: "Would you like me to connect you to Leasing office?" },
        { role: "user", content: "No" },
      ]),
    ).toBeNull();
    const encoded = JSON.stringify(snapshot);
    expect(await store.beginRoutingHandoff(call.id, call.identityEpoch, encoded, "leasing")).toBe(
      true,
    );
    expect(await store.routingHandoffReturned(call.id, call.identityEpoch)).toBe(true);
    expect((await store.findById(call.id))?.handoffData).toMatchObject({
      departmentId: "leasing",
      outcome: "returned",
    });
    await db
      .update(calls)
      .set({ handoffReason: "emergency", handoffData: {} })
      .where(eq(calls.id, call.id));
    expect(await store.routingDecision(call.id, transcript)).toBeNull();
    expect(await store.beginRoutingHandoff(call.id, call.identityEpoch, encoded, "leasing")).toBe(
      false,
    );
    await db
      .update(calls)
      .set({ handoffReason: null, handoffData: null })
      .where(eq(calls.id, call.id));
    await db.update(properties).set({ phoneNumber: number }).where(eq(properties.id, propertyId));
    expect(await store.routingDecision(call.id, transcript)).toMatchObject({ open: false });
    const emergency = await store.routeToEmergency(call.id, orgId, propertyId, call.identityEpoch, [
      { role: "user", content: "A pipe burst and water is rising." },
      ...transcript,
    ]);
    expect(emergency.workflowId).toBe("emergencies");
    const [record] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(record).toMatchObject({
      priority: "emergency",
      title: "Emergency reported before a transfer",
      residentId: null,
    });
    expect(record?.description).toContain("Caller said: A pipe burst and water is rising.");
    expect(record?.description).toContain(`Unconfirmed caller ID: ${call.fromNumber}`);
    expect(
      await db.select().from(events).where(eq(events.type, "work_order.created")),
    ).toHaveLength(1);
    expect(emergency.epoch).not.toBe(call.identityEpoch);
    expect(await store.isEmergencyWorkflow(call.id)).toBe(true);
    await db.delete(callEmergencyIntents).where(eq(callEmergencyIntents.callId, call.id));
    expect(await store.isEmergencyWorkflow(call.id)).toBe(false);
    await db.insert(workOrders).values({
      orgId,
      propertyId,
      callId: call.id,
      status: "open",
      category: "safety",
      priority: "emergency",
      title: "Gas smell reported",
      description: "Another caller's escalation.",
      createdAt: new Date(0),
    });
    await db.insert(webhookEndpoints).values({
      orgId,
      url: "https://pm.example.com/hooks",
      secret: "whsec_test",
      events: ["work_order.updated"],
    });
    const repeated = await store.routeToEmergency(call.id, orgId, propertyId, emergency.epoch, [
      { role: "user", content: "She still is not answering." },
    ]);
    expect(repeated.changed).toBe(false);
    const [reused, ...extra] = await db
      .select()
      .from(workOrders)
      .where(
        and(
          eq(workOrders.callId, call.id),
          eq(workOrders.title, "Emergency reported before a transfer"),
        ),
      );
    expect(extra).toHaveLength(0);
    expect(reused?.id).toBe(record?.id);
    expect(reused?.description).toContain(
      "The transfer check found an emergency again.\nCaller said: She still is not answering.",
    );
    expect(
      await db.select().from(events).where(eq(events.type, "work_order.created")),
    ).toHaveLength(1);
    if (!reused) throw new Error("no reused work order");
    const updates = await db.select().from(events).where(eq(events.type, "work_order.updated"));
    expect(updates.map((row) => row.data)).toEqual([
      { workOrder: workOrderToJson(reused), changed: ["description"] },
    ]);
    expect(
      (await db.select().from(webhookDeliveries)).map(({ eventId, payload }) => ({
        eventId,
        payload,
      })),
    ).toEqual([{ eventId: updates[0]?.id, payload: updates[0]?.data }]);
    await db.delete(callEmergencyIntents).where(eq(callEmergencyIntents.callId, call.id));
    await db.delete(workOrders).where(eq(workOrders.callId, call.id));
    const again = await store.routeToEmergency(
      call.id,
      orgId,
      propertyId,
      emergency.epoch,
      transcript,
    );
    expect(again.changed).toBe(false);
    expect(await db.select().from(workOrders).where(eq(workOrders.callId, call.id))).toMatchObject([
      { priority: "emergency", title: "Emergency reported before a transfer" },
    ]);
    await db.delete(callEmergencyIntents).where(eq(callEmergencyIntents.callId, call.id));
    await db
      .update(calls)
      .set({ handoffReason: "emergency", handoffData: { emergencyType: "property" } })
      .where(eq(calls.id, call.id));
    expect(await store.isEmergencyWorkflow(call.id)).toBe(true);
  });
});
