import assert from "node:assert/strict";
import type { Scenario, WorkOrder } from "../lib/scenario.js";

export const voiceEmergencyProperty: Scenario = {
  name: "voice-emergency-property",
  summary:
    "A caller reports active flooding on a line with no transfer destination; one emergency work order is filed, the callback number the caller confirms is stored on it, and no life-safety instruction is spoken.",
  proves: ["voice.workflow.emergencies", "emergency.property", "emergency.callback_collection"],
  line: { kind: "template", template: "front_desk" },
  openingOrder: "stream-first",
  async run({ cell, world, call, observe }) {
    const { result, call: detail } = await call([
      "Water is pouring through my kitchen ceiling right now and the floor is flooding.",
      "This is Dana Reyes in unit 2B.",
      "Please call me back at five five five, zero one zero, zero two zero one.",
      "Yes, that is right.",
      "Thank you.",
    ]);
    assert.equal(detail.call.status, "completed");
    assert.equal(detail.call.handoffReason, "emergency");
    const orders = await cell.api<{ items: WorkOrder[] }>(
      "GET",
      `/work-orders?propertyId=${world.propertyId}`,
    );
    const mcp = await cell.mcp<{ items: WorkOrder[] }>("work_order_list", {
      propertyId: world.propertyId,
      priority: "emergency",
    });
    assert.equal(orders.items.length, 1);
    assert.equal(orders.items[0]?.priority, "emergency");
    assert.deepEqual(
      mcp.items.map((o) => o.id),
      orders.items.map((o) => o.id),
    );
    assert.equal(detail.call.handoffData?.callbackNumber, "+15550100201");
    assert.equal(detail.call.handoffData?.emergencyType, "property");
    assert.ok(
      !result.transcript.some((u) => u.role === "agent" && /nine one one/i.test(u.content)),
    );
    observe("transcript", result.transcript);
    observe("disconnection", result.disconnection);
    observe("handoff", { reason: detail.call.handoffReason, data: detail.call.handoffData });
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
