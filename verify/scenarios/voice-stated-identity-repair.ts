import assert from "node:assert/strict";
import type { Scenario, WorkOrder } from "../lib/scenario.js";

const ASKS_IDENTITY =
  /\b(?:(?:can|could|may) I (?:get|have)|what(?:'s| is)|tell me|give me|which)\b[^.?!]*\b(?:your|the) (?:full )?(?:name|unit)\b|\bwhich unit\b|\bwho am I speaking\b/i;
const CONFIRMS_IDENTITY =
  /\bRobert\b[^.?!]*\b(?:101|one (?:zero|oh) one|one hundred (?:and )?one)\b/i;

export const voiceStatedIdentityRepair: Scenario = {
  name: "voice-stated-identity-repair",
  summary:
    "Replays the staging maintenance call of 2026-11-24: the caller gives their name and unit as speech-to-text heard them, the agent asks what they need, and the caller reports a leaking toilet. The agent never asks for the name or unit again (at most one short confirmation), looks the caller up as Robert in unit 101, and the repair order carries that resident and unit.",
  proves: ["voice.caller_words.after_selection", "voice.workflow.report_repair"],
  line: { kind: "template", template: "maintenance" },
  openingOrder: "router-first",
  async run({ cell, world, call, observe }) {
    const unit = await cell.api<{ id: string }>("POST", `/properties/${world.propertyId}/units`, {
      label: "101",
    });
    const resident = await cell.api<{ id: string }>("POST", "/residents", {
      name: "Robert Hale",
      phone: "+15550100101",
      unitId: unit.id,
    });
    const lines = [
      "This is Robert in at one zero one",
      "Yes. I I'm calling about a leaking toilet in my guest bathroom.",
      "Yes, that's right. It leaks at the base when I flush. Nothing is flooding.",
      "No, that's everything. Thanks.",
      "Bye.",
    ];
    const { result, call: detail } = await call(lines);
    assert.equal(detail.call.status, "completed");
    assert.deepEqual(
      detail.workflowSwitches.map((s) => s.toWorkflowId),
      ["report_repair"],
    );

    const replies = result.turns.slice(1).map((turn) => turn.content.trim());
    const afterProblem = replies.slice(lines.indexOf(lines[1] ?? ""));
    const asked = afterProblem.filter((reply) => ASKS_IDENTITY.test(reply));
    assert.deepEqual(asked, [], `the agent asked for the name or unit again: ${asked.join(" | ")}`);
    const confirmations = afterProblem.filter((reply) => CONFIRMS_IDENTITY.test(reply));
    assert.ok(confirmations.length <= 1, `confirmed more than once: ${confirmations.join(" | ")}`);

    const lookups = detail.turns.filter(
      (t) => t.role === "tool" && t.toolName === "lookup_resident",
    );
    assert.ok(lookups.length >= 1, "no resident lookup");
    const input = JSON.stringify(lookups[0]?.toolInput ?? {});
    assert.match(input, /Robert/);
    assert.match(input, /"unit_label":"101"/);
    assert.equal(detail.call.unitId, unit.id);
    assert.equal(detail.call.residentId, resident.id);

    const orders = await cell.api<{ items: WorkOrder[] }>(
      "GET",
      `/work-orders?propertyId=${world.propertyId}`,
    );
    assert.equal(orders.items.length, 1);
    const [order] = orders.items;
    assert.ok(order);
    assert.equal(order.unitId, unit.id);
    assert.equal(order.residentId, resident.id);
    assert.equal(order.category, "plumbing");
    assert.notEqual(order.priority, "emergency");

    observe("transcript", result.transcript);
    observe("turns", result.turns);
    observe(
      "tools",
      detail.turns
        .filter((t) => t.role === "tool")
        .map((t) => ({ name: t.toolName, input: t.toolInput })),
    );
    observe("order", {
      linkedUnit: order.unitId === unit.id,
      linkedResident: order.residentId === resident.id,
      category: order.category,
      priority: order.priority,
    });
  },
};
