import assert from "node:assert/strict";
import type { Scenario } from "../lib/scenario.js";

type Lead = {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  status: string;
  callId?: string | null;
};

export const voiceLeasingInquiry: Scenario = {
  name: "voice-leasing-inquiry",
  summary:
    "A prospective renter calls about renting; the agent collects their details and one lead is created, readable through the API and MCP.",
  proves: ["voice.workflow.leasing_inquiry", "api.lead.list", "mcp.lead.list"],
  line: { kind: "template", template: "front_desk" },
  openingOrder: "router-first",
  async run({ cell, world, call, observe }) {
    const { result, call: detail } = await call([
      "Hi, I am looking to rent a two bedroom apartment at Maple Court.",
      "My name is Riley Chen.",
      "My email is riley dot chen at example dot com.",
      "I would like to move in on April first. My budget is about nineteen hundred a month.",
      "No pets. A twelve month lease. I found you online.",
      "Two bedrooms. My phone number is plus one, five five five, two zero one, four four one two. Yes, you can text me.",
      "That is everything, thank you. Bye.",
    ]);
    assert.equal(detail.call.status, "completed");
    assert.ok(detail.workflowSwitches.some((s) => s.toWorkflowId === "inquiry"));
    const api = await cell.api<{ items: Lead[] }>("GET", `/leads?propertyId=${world.propertyId}`);
    const mcp = await cell.mcp<{ items: Lead[] }>("lead_list", { propertyId: world.propertyId });
    assert.equal(api.items.length, 1);
    assert.deepEqual(
      mcp.items.map((l) => l.id),
      api.items.map((l) => l.id),
    );
    assert.equal(api.items[0]?.name, "Riley Chen");
    assert.equal(api.items[0]?.email, null);
    assert.equal(api.items[0]?.phone, "+15552014412");
    observe("transcript", result.transcript);
    observe(
      "tools",
      detail.turns.filter((t) => t.role === "tool").map((t) => t.toolName),
    );
    observe("leads", api.items);
  },
};
