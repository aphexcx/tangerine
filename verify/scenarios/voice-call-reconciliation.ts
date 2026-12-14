import assert from "node:assert/strict";
import type { Scenario, WorkOrder } from "../lib/scenario.js";
import { RESIDENTS } from "../lib/world.js";

export const voiceCallReconciliation: Scenario = {
  name: "voice-call-reconciliation",
  summary:
    "A resident's call ends but neither terminal webhook ever arrives; the reconciliation loop reads the call from Retell, closes it with the final transcript, and triage files the work order.",
  proves: ["post_call.finalize.reconciliation"],
  line: { kind: "legacy" },
  env: { RETELL_RECONCILE_POLL_MS: "200", RETELL_RECONCILE_AFTER_MS: "1000" },
  async run({ cell, world, call, observe }) {
    const callerLines = [
      "Hi, this is Sam Okafor in unit 3C. The light in my bathroom keeps flickering.",
      "It is only the ceiling light, nothing is sparking. You can go in any time.",
      "No, that is all. Thanks.",
      "Bye.",
    ];
    const { result, call: detail } = await call(callerLines, {
      from: RESIDENTS.sam.phone,
      terminalWebhooks: "lost",
    });
    assert.equal(detail.call.status, "completed");
    assert.equal(detail.call.triageStatus, "completed");
    assert.equal(detail.call.residentId, world.residents.sam);
    assert.equal(detail.turns.filter((t) => t.role === "caller").length, 4);
    assert.deepEqual(
      detail.turns.filter((t) => t.role === "caller").map((t) => t.content),
      callerLines,
    );
    const orders = await cell.api<{ items: WorkOrder[] }>(
      "GET",
      `/work-orders?propertyId=${world.propertyId}`,
    );
    assert.equal(orders.items.length, 1);
    assert.equal(orders.items[0]?.unitId, world.units["3C"]);
    assert.equal(orders.items[0]?.residentId, world.residents.sam);
    assert.equal(orders.items[0]?.callId, detail.call.id);
    assert.equal(orders.items[0]?.category, "electrical");
    const stops = (await cell.logs())
      .split("\n")
      .filter((line) => line.includes('"msg":"Retell session stopped"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.callId === detail.call.id);
    assert.equal(stops.length, 1);
    assert.equal(stops[0]?.reason, "drain");
    assert.deepEqual(Object.keys(stops[0] ?? {}).sort(), [
      "callId",
      "level",
      "module",
      "msg",
      "reason",
      "service",
      "time",
    ]);
    observe(
      "sessionStops",
      stops.map(({ level, reason }) => ({ level, reason })),
    );
    observe("transcript", result.transcript);
    observe(
      "workOrders",
      orders.items.map(({ id, unitId, residentId, callId, priority, category, status }) => ({
        id,
        unitId,
        residentId,
        callId,
        priority,
        category,
        status,
      })),
    );
  },
};
