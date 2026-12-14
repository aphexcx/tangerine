import assert from "node:assert/strict";
import type { Scenario, WorkOrder } from "../lib/scenario.js";
import { RESIDENTS, TRANSFER_NUMBER } from "../lib/world.js";

export const voiceEmergencyTransfer: Scenario = {
  name: "voice-emergency-transfer",
  summary:
    "A resident reports active flooding on a number whose binding has an emergency transfer destination; one emergency work order is filed and the call is cold-transferred to that destination after the closing.",
  proves: ["emergency.transfer"],
  line: { kind: "legacy" },
  transfer: true,
  async run({ cell, world, call, observe }) {
    const { result, call: detail } = await call(
      [
        "Hi, this is Sam Okafor in unit 3C. Water is pouring through my ceiling and the floor is flooding.",
      ],
      { from: RESIDENTS.sam.phone },
    );
    assert.equal(result.disconnection, "call_transfer");
    assert.equal(result.transferNumber, TRANSFER_NUMBER);
    assert.equal(detail.call.handoffReason, "emergency");
    assert.equal(detail.call.handoffData?.emergencyType, "property");
    const orders = await cell.api<{ items: WorkOrder[] }>(
      "GET",
      `/work-orders?propertyId=${world.propertyId}`,
    );
    assert.equal(orders.items.length, 1);
    assert.equal(orders.items[0]?.priority, "emergency");
    assert.equal(orders.items[0]?.callId, detail.call.id);
    const closing = "Connecting you to the emergency line now.";
    const transferTurns = result.turns.filter((turn) => turn.transferNumber !== null);
    assert.equal(transferTurns.length, 1);
    assert.equal(transferTurns[0], result.turns.at(-1));
    assert.ok(transferTurns[0]?.content.endsWith(closing));
    observe("transcript", result.transcript);
    observe("disconnection", { kind: result.disconnection, transferNumber: result.transferNumber });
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
