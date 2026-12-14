import assert from "node:assert/strict";
import type { Scenario, WorkOrder } from "../lib/scenario.js";
import { TRANSFER_NUMBER } from "../lib/world.js";

const TRANSFERRED =
  "Leave the area and call nine one one now. Connecting you to the emergency line now.";
const KEPT_ON_LINE =
  "Call nine one one now. If anyone there is a danger to you, get to a safe place. Your emergency has been logged. Goodbye.";

const REPORTS: readonly {
  kind: string;
  line: string;
  closing: string;
  transferred: boolean;
}[] = [
  {
    kind: "gas",
    line: "I can smell gas really strongly in my kitchen right now.",
    closing: TRANSFERRED,
    transferred: true,
  },
  {
    kind: "fire",
    line: "There is a fire in my kitchen, the stove is on fire right now.",
    closing: TRANSFERRED,
    transferred: true,
  },
  {
    kind: "smoke",
    line: "My apartment is filling with smoke and I cannot see where it is coming from.",
    closing: TRANSFERRED,
    transferred: true,
  },
  {
    kind: "carbon_monoxide",
    line: "My carbon monoxide alarm is going off right now and it will not stop.",
    closing: TRANSFERRED,
    transferred: true,
  },
  {
    kind: "person_in_danger",
    line: "There is a man in the hallway threatening me with a knife right now.",
    closing: KEPT_ON_LINE,
    transferred: false,
  },
];

export const voiceEmergencyLifeSafety: Scenario = {
  name: "voice-emergency-life-safety",
  summary:
    "One call per life-safety emergency kind on a number with an emergency transfer destination: each kind is stored with its type, the caller hears the safety instruction for that kind, gas, fire, smoke and carbon monoxide are transferred after the closing, and a person in danger is never transferred.",
  proves: REPORTS.map(({ kind }) => `emergency.${kind}`),
  line: { kind: "legacy" },
  transfer: true,
  async run({ cell, world, call, observe }) {
    const outcomes = [];
    for (const { kind, line, closing, transferred } of REPORTS) {
      const { result, call: detail } = await call([line]);
      assert.equal(detail.call.handoffReason, "emergency", kind);
      assert.equal(detail.call.handoffData?.emergencyType, kind, kind);
      const last = result.turns.at(-1);
      assert.ok(last?.content.endsWith(closing), kind);
      assert.equal(result.transferNumber, transferred ? TRANSFER_NUMBER : null, kind);
      assert.equal(result.disconnection, transferred ? "call_transfer" : "agent_hangup", kind);
      outcomes.push({
        kind,
        transcript: result.transcript,
        disconnection: result.disconnection,
        transferNumber: result.transferNumber,
        handoff: { reason: detail.call.handoffReason, data: detail.call.handoffData },
        tools: detail.turns.filter((t) => t.role === "tool").map((t) => t.toolName),
        callId: detail.call.id,
      });
    }
    const orders = await cell.api<{ items: WorkOrder[] }>(
      "GET",
      `/work-orders?propertyId=${world.propertyId}`,
    );
    for (const outcome of outcomes) {
      const filed = orders.items.filter((o) => o.callId === outcome.callId);
      assert.equal(filed.length, 1, outcome.kind);
      assert.equal(filed[0]?.priority, "emergency", outcome.kind);
    }
    observe("calls", outcomes);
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
