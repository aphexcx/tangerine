import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { WEBHOOK_HOST } from "../lib/fakes-tls.js";
import type { Scenario, WorkOrder } from "../lib/scenario.js";
import { RESIDENTS } from "../lib/world.js";

type Event = { id: string; type: string; data: { call: Record<string, unknown> } };
type Received = {
  signature: string;
  event: string;
  delivery: string;
  contentType: string;
  body: string;
};
type Delivery = {
  id: string;
  endpointId: string;
  eventType: string;
  payload: Event["data"];
  status: string;
  deliveredAt: string | null;
};

export const voiceLegacyMaintenance: Scenario = {
  name: "voice-legacy-maintenance",
  summary:
    "The legacy maintenance agent identifies a resident, files an appliance work order and delivers the completed call, signed, over HTTPS to its active webhook subscriber only.",
  proves: [
    "voice.line.legacy",
    "voice.identify.resident",
    "post_call.triage",
    "post_call.webhook_queue",
    "post_call.webhook_delivery",
  ],
  line: { kind: "legacy" },
  receivesWebhooks: true,
  async run({ cell, world, call, observe }) {
    const subscribed = await cell.api<{ id: string; secret: string }>(
      "POST",
      "/webhook-endpoints",
      {
        url: `https://${WEBHOOK_HOST}:4443/webhooks/subscribed`,
        events: ["call.completed"],
      },
    );
    const paused = await cell.api<{ id: string }>("POST", "/webhook-endpoints", {
      url: "https://webhooks.example.invalid/paused",
      events: ["call.completed"],
    });
    await cell.api("PATCH", `/webhook-endpoints/${paused.id}`, { active: false });
    const unrelated = await cell.api<{ id: string }>("POST", "/webhook-endpoints", {
      url: "https://webhooks.example.invalid/unrelated",
      events: ["lead.created"],
    });
    const { result, call: detail } = await call(
      [
        "Hi, this is Sam Okafor in unit 3C. My dishwasher stopped draining.",
        "It is not leaking, there is just standing water in the bottom. You can go in any time.",
        "No, that is all. Thanks.",
        "Bye.",
      ],
      { from: RESIDENTS.sam.phone },
    );
    assert.equal(detail.call.status, "completed");
    assert.equal(detail.call.triageStatus, "completed");
    assert.equal(detail.call.residentId, world.residents.sam);
    const orders = await cell.api<{ items: WorkOrder[] }>(
      "GET",
      `/work-orders?propertyId=${world.propertyId}`,
    );
    assert.equal(orders.items.length, 1);
    assert.equal(orders.items[0]?.unitId, world.units["3C"]);
    assert.equal(orders.items[0]?.category, "appliance");
    const events = await cell.api<{ items: Event[] }>("GET", "/events?limit=100");
    const completed = events.items.filter(({ type }) => type === "call.completed");
    assert.equal(completed.length, 1);
    const [event] = completed;
    assert.ok(event);
    const {
      id,
      provider,
      providerCallId,
      channel,
      propertyId,
      residentId,
      unitId,
      fromNumber,
      status,
    } = event.data.call;
    const callPayload = {
      id,
      provider,
      providerCallId,
      channel,
      propertyId,
      residentId,
      unitId,
      fromNumber,
      status,
    };
    assert.deepEqual(callPayload, {
      id: detail.call.id,
      provider: "retell",
      providerCallId: detail.call.providerCallId,
      channel: "voice",
      propertyId: world.propertyId,
      residentId: world.residents.sam,
      unitId: world.units["3C"],
      fromNumber: "+15550100301",
      status: "completed",
    });
    const readDeliveries = () => cell.api<{ items: Delivery[] }>("GET", "/webhook-deliveries");
    let deliveries = await readDeliveries();
    const deadline = Date.now() + 20_000;
    while (deliveries.items.some(({ status }) => status === "pending") && Date.now() < deadline) {
      await setTimeout(100);
      deliveries = await readDeliveries();
    }
    assert.equal(deliveries.items.length, 1);
    const [delivery] = deliveries.items;
    assert.ok(delivery);
    assert.equal(delivery.endpointId, subscribed.id);
    assert.notEqual(delivery.endpointId, paused.id);
    assert.notEqual(delivery.endpointId, unrelated.id);
    assert.equal(delivery.eventType, "call.completed");
    assert.equal(delivery.status, "delivered", "the webhook was not delivered within 20 seconds");
    assert.notEqual(delivery.deliveredAt, null);
    assert.deepEqual(delivery.payload, event.data);
    assert.deepEqual(
      cell
        .query<{ eventId: string }>(
          "select event_id as eventId from webhook_deliveries where id = ?",
          delivery.id,
        )
        .map(({ eventId }) => eventId),
      [event.id],
    );
    const response = await fetch(`${cell.harness.fakesUrl}/__verify/state`, {
      headers: { "x-verify-token": cell.harness.controlToken },
    });
    assert.equal(response.status, 200);
    const { journal } = (await response.json()) as {
      journal: {
        service: string;
        method: string;
        path: string;
        outcome: string;
        detail: Received;
      }[];
    };
    const received = journal.filter(({ service }) => service === "webhook");
    assert.deepEqual(
      received.map(({ method, path, outcome }) => [method, path, outcome]),
      [["POST", "/webhooks/subscribed", "served"]],
    );
    const [hook] = received;
    assert.ok(hook);
    const {
      signature,
      event: eventHeader,
      delivery: deliveryHeader,
      contentType,
      body,
    } = hook.detail;
    assert.deepEqual(
      [eventHeader, deliveryHeader, contentType],
      ["call.completed", delivery.id, "application/json"],
    );
    const sent = JSON.parse(body) as { id: string; type: string; createdAt: string; data: unknown };
    assert.deepEqual(
      { id: sent.id, type: sent.type, data: sent.data },
      { id: delivery.id, type: "call.completed", data: event.data },
    );
    assert.equal(typeof event.data.call.durationSeconds, "number");
    const withoutDuration = ({
      call: { durationSeconds: _, ...call },
      ...data
    }: Event["data"]) => ({
      ...data,
      call,
    });
    const parts = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(signature);
    assert.ok(parts, `malformed signature header: ${signature}`);
    assert.equal(
      parts[2],
      createHmac("sha256", subscribed.secret).update(`${parts[1]}.${body}`).digest("hex"),
      "the signature does not verify with the endpoint secret",
    );
    observe("webhookDelivery", {
      path: hook.path,
      event: eventHeader,
      deliveryId: deliveryHeader,
      contentType,
      signatureVerified: true,
      payload: { id: sent.id, type: sent.type, data: withoutDuration(event.data) },
    });
    observe("webhookQueue", {
      type: event.type,
      eventId: event.id,
      deliveryId: delivery.id,
      endpointId: delivery.endpointId,
      status: delivery.status,
      call: callPayload,
    });
    observe("transcript", result.transcript);
    observe(
      "tools",
      detail.turns.filter((t) => t.role === "tool").map((t) => t.toolName),
    );
    observe(
      "workOrders",
      orders.items.map(({ id, unitId, callId, priority, category, status }) => ({
        id,
        unitId,
        callId,
        priority,
        category,
        status,
      })),
    );
  },
};
