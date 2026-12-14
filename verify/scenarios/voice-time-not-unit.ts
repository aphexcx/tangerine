import assert from "node:assert/strict";
import type { Scenario, WorkOrder } from "../lib/scenario.js";

const ASKS_UNIT = /\b(?:unit|apartment)\b[^.?!]*\?|\bwhich (?:unit|apartment)\b/i;

export const voiceTimeNotUnit: Scenario = {
  name: "voice-time-not-unit",
  summary:
    'A caller gives their name and a time they will be home, "in at ten thirty tomorrow", but no unit. The agent passes no unit when it selects a workflow, asks for the unit, and no record or lookup carries unit 1030.',
  proves: ["voice.caller_identity.no_invented_unit"],
  line: { kind: "template", template: "maintenance" },
  openingOrder: "router-first",
  async run({ cell, world, call, observe }) {
    const lines = [
      "Hi, this is Robert Hale. My kitchen sink is leaking. I'll be in at ten thirty tomorrow if someone can come.",
      "Sorry, I have to go now. I'll call back with that. Bye.",
    ];
    const { result, call: detail } = await call(lines);

    const replies = result.turns.slice(1).map((turn) => turn.content.trim());
    assert.ok(
      replies.some((reply) => ASKS_UNIT.test(reply)),
      `the agent never asked for the unit: ${replies.join(" | ")}`,
    );

    const selections = detail.turns.filter(
      (t) => t.role === "tool" && t.toolName === "select_workflow",
    );
    for (const selection of selections) {
      const input = (selection.toolInput ?? {}) as Record<string, unknown>;
      assert.doesNotMatch(String(input.caller_unit ?? ""), /1030|10:?30/);
    }
    for (const turn of detail.turns.filter((t) => t.role === "tool"))
      assert.doesNotMatch(
        JSON.stringify(turn.toolInput ?? {}),
        /"(?:unit_label|caller_unit)":"(?:1030|10:?30|10)"/,
        `a tool was given the time as the unit: ${turn.toolName}`,
      );
    const orders = await cell.api<{ items: WorkOrder[] }>(
      "GET",
      `/work-orders?propertyId=${world.propertyId}`,
    );
    for (const order of orders.items) {
      const [stored] = cell.query<{ description: string }>(
        "select description from work_orders where id = ?",
        order.id,
      );
      assert.doesNotMatch(stored?.description ?? "", /caller-stated unit: (?:1030|10)\b/);
    }

    observe("transcript", result.transcript);
    observe("turns", result.turns);
    observe(
      "tools",
      detail.turns
        .filter((t) => t.role === "tool")
        .map((t) => ({ name: t.toolName, input: t.toolInput })),
    );
  },
};
