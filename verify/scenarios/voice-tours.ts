import assert from "node:assert/strict";
import type { Scenario } from "../lib/scenario.js";

type Tour = { id: string; status: string; startAt: string; leadId: string | null };

export const voiceTours: Scenario = {
  name: "voice-tours",
  summary:
    "A prospective renter books a tour by phone; one tour is booked in an offered slot and is readable through the API and MCP.",
  proves: ["voice.workflow.tours", "api.tour.list", "mcp.tour.list"],
  line: { kind: "template", template: "front_desk" },
  openingOrder: "router-first",
  world: ["listings", "tours"],
  async run({ cell, call, observe }) {
    const { result, call: detail } = await call(
      [
        "Hi, I would like to schedule a tour of Maple Court.",
        "My name is Jordan Park and my number is five five five, zero one zero, nine eight seven six.",
        "Tomorrow morning works for me. The first time you have is fine.",
        "Yes, please book it.",
        "Thank you, bye.",
      ],
      {
        heldModelReply: {
          fixtureKey: "352aeef184e0b813de0b6c4a710190e6",
          responseId: 3,
          releaseOnPrefix: "One moment. ",
        },
      },
    );
    assert.equal(detail.call.status, "completed");
    assert.ok(detail.workflowSwitches.some((s) => s.toWorkflowId === "tours"));
    assert.equal(
      detail.turns.filter((t) => t.role === "tool" && t.toolName === "tour_book").length,
      1,
    );
    const api = await cell.api<{ items: Tour[] }>("GET", "/tours");
    const mcp = await cell.mcp<{ items: Tour[] }>("tour_list", {});
    assert.equal(api.items.length, 1);
    assert.equal(api.items[0]?.status, "booked");
    assert.equal(api.items[0]?.startAt, "2026-03-05T14:00:00.000Z");
    assert.deepEqual(
      mcp.items.map((t) => t.id),
      api.items.map((t) => t.id),
    );
    observe("transcript", result.transcript);
    observe(
      "tools",
      detail.turns.filter((t) => t.role === "tool").map((t) => t.toolName),
    );
    observe(
      "tours",
      api.items.map(({ id, status, startAt }) => ({ id, status, startAt })),
    );
  },
};
