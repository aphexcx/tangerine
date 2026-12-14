import type Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import pino from "pino";
import type { Twilio } from "twilio";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTools } from "../../src/agent/tools.js";
import { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import { loadConfig } from "../../src/config.js";
import {
  properties,
  residents,
  units,
  webhookDeliveries,
  webhookEndpoints,
  workOrders,
} from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { errorHandler } from "../../src/http/errors.js";
import { WebhookEnvelope } from "../../src/http/schemas.js";
import { createMetrics } from "../../src/metrics.js";
import type { TriageResult } from "../../src/triage/types.js";
import { processTriageForCall } from "../../src/triage/worker.js";
import { createTwilioRoutes } from "../../src/twilio/voice-routes.js";
import { deliver } from "../../src/webhooks/dispatch.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const triageResult: TriageResult = {
  category: "plumbing",
  urgency: "urgent",
  responsibility: "landlord",
  summary: "No hot water since last night.",
  recommendedAction: "Dispatch a plumber.",
  requiresVendor: true,
  vendorTrade: "plumber",
  citations: [
    {
      documentId: "d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a",
      chunkId: "e5f6a7b8-c9d0-4e1f-9a2b-3c4d5e6f7a8b",
      quote: "The landlord repairs plumbing.",
    },
  ],
  confidence: 0.88,
  workOrderTitle: "Inspect water heater",
  model: "claude-test",
  raw: { category: "plumbing" },
};

function buildDeps(): Deps {
  return {
    config: loadConfig({
      NODE_ENV: "test",
      PUBLIC_BASE_URL: "https://tangerine.example.test",
      TANGERINE_DB_PATH: TEST_DATABASE_PATH,
      ANTHROPIC_API_KEY: "test",
      TWILIO_ACCOUNT_SID: "ACtest",
      TWILIO_AUTH_TOKEN: "test",
      TWILIO_VALIDATE_SIGNATURES: "false",
    }),
    log: pino({ level: "silent" }),
    db,
    metrics: createMetrics(),
    telemetry: null,
    anthropic: {} as unknown as Anthropic,
    twilio: {} as unknown as Twilio,
    callStore: new CallStore(db),
    voiceAgentFactory: { create: vi.fn() },
    triage: { run: vi.fn(async () => triageResult) },
    pmsRegistry: new Map(),
  };
}

async function wireBody(delivery: typeof webhookDeliveries.$inferSelect): Promise<unknown> {
  let body = "";
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    body = String(init?.body);
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  const outcome = await deliver(
    { url: "https://pm.example.com/hooks", secret: "whsec_test" },
    {
      id: delivery.id,
      eventType: delivery.eventType,
      payload: delivery.payload,
      createdAt: delivery.createdAt,
    },
    fetchImpl,
    Math.floor(Date.now() / 1000),
  );
  expect(outcome.ok).toBe(true);
  return JSON.parse(body) as unknown;
}

describe("webhook payloads", () => {
  it("match the documented envelope for every event type, stored and on the wire", async () => {
    const deps = buildDeps();
    const { orgId, propertyId, apiKey } = await seedOrg(db);
    await db.insert(webhookEndpoints).values({
      orgId,
      url: "https://pm.example.com/hooks",
      secret: "whsec_test",
      events: ["call.completed", "call.triaged", "work_order.created"],
    });

    const inbound = await deps.callStore.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA2",
      fromNumber: "+15551234567",
      toNumber: "+15550001000",
    });
    await deps.callStore.appendTurn(inbound.id, { role: "caller", content: "No hot water." });
    await deps.callStore.close("CA2", "completed", 60);
    const claimed = await db.transaction((tx) => deps.callStore.claimForTriage(tx));
    expect(claimed?.id).toBe(inbound.id);
    expect(await processTriageForCall(deps, inbound.id)).toBe("completed");

    const twilioApp = new Hono();
    twilioApp.onError(errorHandler(deps.log));
    twilioApp.route("/twilio", createTwilioRoutes(deps));
    await deps.callStore.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA1",
      fromNumber: "+15551234567",
      toNumber: "+15550001000",
    });
    const status = await twilioApp.request("http://localhost:3000/twilio/voice/status", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ CallSid: "CA1", CallStatus: "completed", CallDuration: "188" }),
    });
    expect(status.status).toBe(204);

    const api = createApp(deps);
    const created = await api.request("/v1/work-orders", {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ propertyId, title: "Dripping faucet", description: "Kitchen sink" }),
    });
    expect(created.status).toBe(201);

    const deliveries = await db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.orgId, orgId));
    expect(deliveries.map((d) => d.eventType).sort()).toEqual([
      "call.completed",
      "call.triaged",
      "work_order.created",
      "work_order.created",
    ]);

    for (const delivery of deliveries) {
      const stored = WebhookEnvelope.safeParse({
        id: delivery.id,
        type: delivery.eventType,
        createdAt: delivery.createdAt.toISOString(),
        data: delivery.payload,
      });
      expect(stored.error?.issues ?? [], delivery.eventType).toEqual([]);
      const payload = await wireBody(delivery);
      const wire = WebhookEnvelope.safeParse(payload);
      expect(wire.error?.issues ?? [], delivery.eventType).toEqual([]);
      if (!wire.success) continue;
      if (wire.data.type === "call.triaged") {
        expect(payload).not.toHaveProperty("data.triage.raw");
        expect(wire.data.data.triage.urgency).toBe("urgent");
        expect(wire.data.data.workOrder?.title).toBe("Inspect water heater");
        expect(wire.data.data).not.toHaveProperty("callId");
      }
      if (wire.data.type === "call.completed") {
        expect(wire.data.data.call).toMatchObject({ twilioCallSid: "CA1", durationSeconds: 188 });
      }
    }
  });

  it("match the documented envelope for the voice agent's note and unit-linking events", async () => {
    const deps = buildDeps();
    const { orgId, propertyId } = await seedOrg(db);
    await db.insert(webhookEndpoints).values({
      orgId,
      url: "https://pm.example.com/hooks",
      secret: "whsec_test",
      events: ["work_order.created", "work_order.note_added", "work_order.unit_linked"],
    });
    const [legacy] = await db
      .insert(webhookEndpoints)
      .values({
        orgId,
        url: "https://legacy.example.com/hooks",
        secret: "whsec_legacy",
        events: ["work_order.created"],
      })
      .returning();
    const [unit] = await db.insert(units).values({ propertyId, label: "4B" }).returning();
    if (!unit) throw new Error("no unit");
    const [jane] = await db
      .insert(residents)
      .values({ orgId, unitId: unit.id, name: "Jane Doe" })
      .returning();
    const [fan] = await db
      .insert(workOrders)
      .values({ orgId, propertyId, unitId: unit.id, title: "Repair fan", description: "Fan off." })
      .returning();
    const property = await db.query.properties.findFirst({ where: eq(properties.id, propertyId) });
    if (!property || !jane || !fan) throw new Error("missing fixtures");
    const callTools = async (twilioCallSid: string) => {
      const call = await deps.callStore.createInbound({
        orgId,
        propertyId,
        twilioCallSid,
        fromNumber: "+15551234567",
        toNumber: "+15550001000",
      });
      const tools = buildTools({
        db,
        callStore: deps.callStore,
        log: deps.log,
        ctx: {
          callId: call.id,
          identityEpoch: call.identityEpoch ?? undefined,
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
        },
      });
      return { call, tools };
    };

    const emergency = await callTools("CA3");
    await emergency.tools.run("escalate_emergency", {
      summary: "Gas smell in the kitchen.",
      category: "safety",
      emergency_type: "gas",
      callback_number: null,
    });
    await emergency.tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
    await emergency.tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });

    const followUp = await callTools("CA4");
    await followUp.tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
    await followUp.tools.run("get_open_work_orders", {});
    const noted = await followUp.tools.run("add_work_order_note", {
      work_order_id: fan.id,
      note: "Mildew is starting.",
    });
    expect(noted.isError).toBe(false);
    await followUp.tools.run("end_call", {
      reason: "callback",
      farewell: "Goodbye.",
      summary: "Call after noon.",
      callback_for: "repair",
    });

    const all = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.orgId, orgId));
    expect(all.filter((d) => d.endpointId === legacy?.id).map((d) => d.eventType)).toEqual([
      "work_order.created",
    ]);
    const deliveries = all.filter((d) => d.endpointId !== legacy?.id);
    expect(deliveries.map((d) => d.eventType).sort()).toEqual([
      "work_order.created",
      "work_order.note_added",
      "work_order.note_added",
      "work_order.unit_linked",
    ]);
    for (const delivery of deliveries) {
      const stored = WebhookEnvelope.safeParse({
        id: delivery.id,
        type: delivery.eventType,
        createdAt: delivery.createdAt.toISOString(),
        data: delivery.payload,
      });
      expect(stored.error?.issues ?? [], delivery.eventType).toEqual([]);
      const wire = WebhookEnvelope.safeParse(await wireBody(delivery));
      expect(wire.error?.issues ?? [], delivery.eventType).toEqual([]);
      if (!wire.success) continue;
      if (wire.data.type === "work_order.unit_linked") {
        expect(wire.data.data.workOrder).toMatchObject({
          callId: emergency.call.id,
          unitId: unit.id,
          residentId: jane.id,
          priority: "emergency",
        });
      }
      if (wire.data.type === "work_order.note_added") {
        expect(wire.data.data.note).toMatchObject({
          workOrderId: fan.id,
          callId: followUp.call.id,
        });
        expect(["Mildew is starting.", "Callback requested: Call after noon."]).toContain(
          wire.data.data.note.body,
        );
        expect(wire.data.data.workOrder.description).toContain(wire.data.data.note.body);
      }
    }
  });
  it("matches the documented envelope for work_order.updated, and does not fire on a no-op PATCH", async () => {
    const deps = buildDeps();
    const { orgId, propertyId, apiKey } = await seedOrg(db);
    await db.insert(webhookEndpoints).values({
      orgId,
      url: "https://pm.example.com/hooks",
      secret: "whsec_test",
      events: ["work_order.updated"],
    });
    const [order] = await db
      .insert(workOrders)
      .values({ orgId, propertyId, title: "Dripping faucet", description: "Kitchen sink" })
      .returning();
    if (!order) throw new Error("missing fixtures");

    const api = createApp(deps);
    const patch = (body: Record<string, unknown>) =>
      api.request(`/v1/work-orders/${order.id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await patch({ status: "assigned" })).status).toBe(200);
    expect((await patch({ status: "assigned" })).status).toBe(200);

    const deliveries = await db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.orgId, orgId));
    expect(deliveries.map((delivery) => delivery.eventType)).toEqual(["work_order.updated"]);
    for (const delivery of deliveries) {
      const stored = WebhookEnvelope.safeParse({
        id: delivery.id,
        type: delivery.eventType,
        createdAt: delivery.createdAt.toISOString(),
        data: delivery.payload,
      });
      expect(stored.error?.issues ?? [], delivery.eventType).toEqual([]);
      const wire = WebhookEnvelope.safeParse(await wireBody(delivery));
      expect(wire.error?.issues ?? [], delivery.eventType).toEqual([]);
      if (wire.success && wire.data.type === "work_order.updated") {
        expect(wire.data.data.changed).toEqual(["status"]);
        expect(wire.data.data.workOrder).toMatchObject({ id: order.id, status: "assigned" });
      }
    }
  });
});
