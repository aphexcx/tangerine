import assert from "node:assert/strict";
import type { Scenario } from "../lib/scenario.js";

type Lead = { id: string; name: string | null; phone: string | null; callId?: string | null };

const ASKS_NAME =
  /\b(?:(?:can|could|may) I (?:get|have)|what(?:'s| is)|tell me|give me)\b[^.?!]*\byour (?:full |first |last )?name\b|\bwho am I speaking\b/i;

export const voiceStatedIdentityLeasing: Scenario = {
  name: "voice-stated-identity-leasing",
  summary:
    "A renter gives their name first, then asks about an available home, then asks for a callback. The leasing follow-up is saved under the name given at the start of the call and the agent never asks for it again.",
  proves: ["voice.caller_words.after_selection", "voice.workflow.leasing_inquiry"],
  line: { kind: "template", template: "front_desk" },
  world: ["listings"],
  openingOrder: "router-first",
  async run({ cell, world, call, observe }) {
    const lines = [
      "Hi, my name is Morgan Ellis.",
      "Do you have any two bedroom apartments available?",
      "Great. Can someone from the leasing office call me back about it?",
      "My number is five five five, two zero one, four four one two. I'd like to move in on April first, and my budget is about nineteen hundred a month.",
      "No pets, a twelve month lease, and I found you online. Yes, you can text me.",
      "That's everything, thanks. Bye.",
    ];
    const { result, call: detail } = await call(lines);
    assert.equal(detail.call.status, "completed");
    assert.ok(detail.workflowSwitches.some((s) => s.toWorkflowId === "inquiry"));

    const replies = result.turns.slice(1).map((turn) => turn.content.trim());
    const asked = replies.filter((reply) => ASKS_NAME.test(reply));
    assert.deepEqual(asked, [], `the agent asked for the name again: ${asked.join(" | ")}`);

    const leads = await cell.api<{ items: Lead[] }>("GET", `/leads?propertyId=${world.propertyId}`);
    assert.equal(leads.items.length, 1);
    assert.equal(leads.items[0]?.name, "Morgan Ellis");
    assert.equal(leads.items[0]?.phone, "+15552014412");

    observe("transcript", result.transcript);
    observe("turns", result.turns);
    observe(
      "tools",
      detail.turns.filter((t) => t.role === "tool").map((t) => t.toolName),
    );
    observe("leads", leads.items);
  },
};
