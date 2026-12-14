import assert from "node:assert/strict";
import type { Scenario } from "../lib/scenario.js";

type Lead = {
  id: string;
  name: string;
  phone: string;
  budget: number | null;
  bedrooms: number | null;
  moveInDate: string | null;
  status: string;
};
type Tour = { id: string; status: string; leadId: string | null };

const SHARED = "+15550104400";
const SPOKEN = "plus one, five five five, zero one zero, four four zero zero";

export const voiceSharedNumberLeads: Scenario = {
  name: "voice-shared-number-leads",
  summary:
    "Two people call from one household number: the first saves a leasing inquiry, the second books a tour and gets a lead of their own without touching the first, and the first calling again updates only their own lead.",
  proves: ["voice.leads.shared_number"],
  line: { kind: "template", template: "front_desk" },
  openingOrder: "router-first",
  world: ["listings", "tours"],
  async run({ cell, call, observe }) {
    const leadsOnNumber = async () =>
      (await cell.api<{ items: Lead[] }>("GET", `/leads?phone=${encodeURIComponent(SHARED)}`))
        .items;
    const named = (leads: Lead[], name: string) => {
      const lead = leads.find((item) => item.name === name);
      assert.ok(lead, name);
      return lead;
    };

    const first = await call(
      [
        "Hi, my name is Ana Lee. I would like the office to follow up with me about renting a two bedroom at Maple Court.",
        "I would like to move in on April first. Two bedrooms, my budget is about nineteen hundred a month, and no pets.",
        `My phone number is ${SPOKEN}.`,
        "My name is Ana Lee, and yes, please save it.",
        "That is everything, thank you. Bye.",
      ],
      { from: SHARED },
    );
    assert.ok(first.call.workflowSwitches.some((s) => s.toWorkflowId === "inquiry"));
    const afterFirst = await leadsOnNumber();
    assert.equal(afterFirst.length, 1);
    const ana = named(afterFirst, "Ana Lee");
    assert.equal(ana.budget, 1900);

    const second = await call(
      [
        "Hi, I would like to schedule a tour of Maple Court.",
        `My name is Bo Park and my number is ${SPOKEN}.`,
        "Tomorrow morning works for me. The first time you have is fine.",
        "Yes, please book it.",
        "Thank you, bye.",
      ],
      {
        from: SHARED,
        heldModelReply: {
          fixtureKey: "0fcb9a5f4b2809c23eeeff7590252dff",
          responseId: 3,
          releaseOnPrefix: "One moment. ",
        },
      },
    );
    assert.ok(second.call.workflowSwitches.some((s) => s.toWorkflowId === "tours"));
    assert.equal(
      second.call.turns.filter((t) => t.role === "tool" && t.toolName === "tour_book").length,
      1,
    );
    const afterSecond = await leadsOnNumber();
    assert.equal(afterSecond.length, 2);
    assert.deepEqual(named(afterSecond, "Ana Lee"), ana);
    const bo = named(afterSecond, "Bo Park");
    assert.equal(bo.phone, SHARED);
    const tours = await cell.api<{ items: Tour[] }>("GET", "/tours");
    assert.equal(tours.items.length, 1);
    assert.equal(tours.items[0]?.leadId, bo.id);

    const third = await call(
      [
        "Hi, this is Ana Lee again. Please update my rental inquiry for a two bedroom at Maple Court, the office can follow up with me.",
        "Still April first and two bedrooms, no pets, but my budget has gone up to twenty one hundred a month.",
        `My phone number is ${SPOKEN}.`,
        "My name is Ana Lee, and yes, please save it.",
        "That is all, thank you. Bye.",
      ],
      { from: SHARED },
    );
    assert.ok(third.call.workflowSwitches.some((s) => s.toWorkflowId === "inquiry"));
    const afterThird = await leadsOnNumber();
    assert.equal(afterThird.length, 2);
    const anaAgain = named(afterThird, "Ana Lee");
    assert.equal(anaAgain.id, ana.id);
    assert.equal(anaAgain.budget, 2100);
    assert.deepEqual(named(afterThird, "Bo Park"), bo);

    observe(
      "calls",
      [first, second, third].map(({ result, call: detail }) => ({
        transcript: result.transcript,
        tools: detail.turns.filter((t) => t.role === "tool").map((t) => t.toolName),
      })),
    );
    observe("leads", afterThird);
    observe("tours", tours.items);
  },
};
