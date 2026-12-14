import assert from "node:assert/strict";
import type { Scenario, WorkOrder } from "../lib/scenario.js";

export const voiceAvailability: Scenario = {
  name: "voice-availability",
  summary:
    "A caller asks what is available to rent; the agent answers from the published listing and files nothing. The cell sets RETELL_INTERRUPTION_SENSITIVITY, so the socket sends one update_agent frame with that value before any response, and the call log records it.",
  proves: ["voice.workflow.availability_answers", "voice.retell.interruption_sensitivity"],
  line: { kind: "template", template: "front_desk" },
  openingOrder: "router-first",
  world: ["listings"],
  env: { RETELL_INTERRUPTION_SENSITIVITY: "0.7" },
  async run({ cell, world, call, observe }) {
    const { result, call: detail } = await call([
      "Hi, do you have any two bedroom apartments available right now?",
      "What is the rent for that one?",
      "Okay, thanks. That is all. Bye.",
    ]);
    assert.equal(detail.call.status, "completed");
    assert.deepEqual(result.agentUpdates, [
      { agentConfig: { interruption_sensitivity: 0.7 }, responsesBefore: 0 },
    ]);
    const started = (await cell.logs())
      .split("\n")
      .filter((line) => line.includes('"Retell session started"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.providerCallId === detail.call.providerCallId);
    assert.deepEqual(
      started.map((line) => line.interruptionSensitivity),
      [0.7],
    );
    assert.ok(detail.workflowSwitches.some((s) => s.toWorkflowId === "availability_answers"));
    const orders = await cell.api<{ items: WorkOrder[] }>(
      "GET",
      `/work-orders?propertyId=${world.propertyId}`,
    );
    assert.equal(orders.items.length, 0);
    assert.ok(
      detail.turns.some(
        (t) =>
          t.role === "tool" &&
          t.toolName === "search_listings" &&
          JSON.stringify(t.toolOutput).includes("1850"),
      ),
    );
    observe("transcript", result.transcript);
    observe(
      "tools",
      detail.turns.filter((t) => t.role === "tool").map((t) => t.toolName),
    );
    observe("workflowSwitches", detail.workflowSwitches);
    observe("agentUpdates", result.agentUpdates);
  },
};
