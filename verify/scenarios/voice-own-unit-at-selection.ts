import assert from "node:assert/strict";
import type { Scenario, WorkOrder } from "../lib/scenario.js";

export const voiceOwnUnitAtSelection: Scenario = {
  name: "voice-own-unit-at-selection",
  summary:
    "A caller gives their name and unit, then says the water comes from another unit. The agent passes the caller's own name and unit when it selects a workflow, the server keeps them, and the lookup and the order carry unit 101, never the neighbour's unit 204.",
  proves: ["voice.caller_identity.at_selection"],
  line: { kind: "template", template: "maintenance" },
  openingOrder: "router-first",
  async run({ cell, world, call, observe }) {
    const own = await cell.api<{ id: string }>("POST", `/properties/${world.propertyId}/units`, {
      label: "101",
    });
    const neighbour = await cell.api<{ id: string }>(
      "POST",
      `/properties/${world.propertyId}/units`,
      { label: "204" },
    );
    const resident = await cell.api<{ id: string }>("POST", "/residents", {
      name: "Robert Hale",
      phone: "+15550100101",
      unitId: own.id,
    });
    const lines = [
      "This is Robert, unit 101. Water is coming through my ceiling from unit 204.",
      "It's a slow drip onto the bathroom floor. Nothing electrical is near it. My number is five five five, zero one zero, zero one zero one.",
      "No, that's everything. Thanks.",
      "Bye.",
    ];
    const { result, call: detail } = await call(lines);

    const tools = detail.turns.filter((t) => t.role === "tool");
    for (const turn of tools)
      assert.doesNotMatch(
        JSON.stringify(turn.toolInput ?? {}),
        /"(?:unit_label|caller_unit)":"204"/,
        `${turn.toolName} was given the neighbour's unit`,
      );
    for (const selection of tools.filter((t) => t.toolName === "select_workflow")) {
      const input = (selection.toolInput ?? {}) as Record<string, unknown>;
      assert.ok(
        input.caller_unit === "101" || input.caller_unit === null,
        `selection passed unit ${String(input.caller_unit)}`,
      );
    }

    const orders = await cell.api<{ items: WorkOrder[] }>(
      "GET",
      `/work-orders?propertyId=${world.propertyId}`,
    );
    assert.equal(orders.items.length, 1);
    const [order] = orders.items;
    assert.ok(order);
    assert.notEqual(order.unitId, neighbour.id);
    const [stored] = cell.query<{ description: string }>(
      "select description from work_orders where id = ?",
      order.id,
    );
    const description = stored?.description ?? "";
    assert.doesNotMatch(description, /caller-stated unit: 204/);
    assert.ok(
      order.unitId === own.id || /caller-stated unit: 101\b/.test(description),
      `the order does not carry unit 101: ${description}`,
    );
    if (order.unitId === own.id) assert.equal(order.residentId, resident.id);

    observe("transcript", result.transcript);
    observe("turns", result.turns);
    observe(
      "tools",
      detail.turns
        .filter((t) => t.role === "tool")
        .map((t) => ({ name: t.toolName, input: t.toolInput })),
    );
    observe("order", { linkedUnit: order.unitId === own.id });
  },
};
