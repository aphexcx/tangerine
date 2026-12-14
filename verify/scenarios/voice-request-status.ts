import assert from "node:assert/strict";
import type { Scenario, WorkOrder } from "../lib/scenario.js";
import { RESIDENTS } from "../lib/world.js";

export const voiceRequestStatus: Scenario = {
  name: "voice-request-status",
  summary:
    "A resident with an open work order asks for its status; the agent identifies them, reads the order on file and files nothing new.",
  proves: ["voice.workflow.request_status", "voice.identify.resident", "post_call.triage"],
  line: { kind: "template", template: "front_desk" },
  openingOrder: "router-first",
  world: ["openWorkOrder"],
  async run({ cell, world, call, observe }) {
    const { result, call: detail } = await call(
      [
        "Hi, this is Sam Okafor in unit 3C. I am calling to check on my window repair.",
        "Okay, thank you. That is all I needed.",
        "Bye.",
      ],
      { from: RESIDENTS.sam.phone },
    );
    assert.equal(detail.call.status, "completed");
    assert.equal(detail.call.residentId, world.residents.sam);
    assert.ok(detail.workflowSwitches.some((s) => s.toWorkflowId === "request_status"));
    const orders = await cell.api<{ items: WorkOrder[] }>(
      "GET",
      `/work-orders?propertyId=${world.propertyId}`,
    );
    assert.equal(orders.items.length, 1);
    assert.equal(orders.items[0]?.callId, null);
    assert.deepEqual(detail.workOrders, []);
    assert.equal(detail.call.triageStatus, "completed");
    const orderId = orders.items[0]?.id;
    assert.ok(orderId);
    assert.ok(
      detail.turns.some(
        (t) =>
          t.role === "tool" &&
          t.toolName === "get_open_work_orders" &&
          JSON.stringify(t.toolOutput).includes(orderId),
      ),
    );
    observe("transcript", result.transcript);
    observe(
      "tools",
      detail.turns.filter((t) => t.role === "tool").map((t) => t.toolName),
    );
    observe("workflowSwitches", detail.workflowSwitches);
    observe("call", {
      status: detail.call.status,
      triageStatus: detail.call.triageStatus,
      handoffReason: detail.call.handoffReason,
    });
  },
};
