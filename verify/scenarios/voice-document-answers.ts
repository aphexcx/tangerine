import assert from "node:assert/strict";
import type { Scenario, WorkOrder } from "../lib/scenario.js";

export const voiceDocumentAnswers: Scenario = {
  name: "voice-document-answers",
  summary:
    "A caller asks policy questions the property documents answer; the agent searches the documents and files nothing.",
  proves: ["voice.workflow.document_answers"],
  line: { kind: "template", template: "front_desk" },
  openingOrder: "router-first",
  async run({ cell, world, call, observe }) {
    const { result, call: detail } = await call([
      "Hi, how many pets am I allowed to have in my apartment?",
      "And how much is the monthly pet rent?",
      "Great, that is all. Bye.",
    ]);
    assert.equal(detail.call.status, "completed");
    assert.ok(detail.workflowSwitches.some((s) => s.toWorkflowId === "document_answers"));
    assert.ok(detail.turns.some((t) => t.role === "tool" && t.toolName === "search_documents"));
    const orders = await cell.api<{ items: WorkOrder[] }>(
      "GET",
      `/work-orders?propertyId=${world.propertyId}`,
    );
    assert.equal(orders.items.length, 0);
    observe("transcript", result.transcript);
    observe(
      "tools",
      detail.turns.filter((t) => t.role === "tool").map((t) => t.toolName),
    );
    observe("workflowSwitches", detail.workflowSwitches);
  },
};
