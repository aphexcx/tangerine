import assert from "node:assert/strict";
import type { Scenario, WorkOrder } from "../lib/scenario.js";
import { RESIDENTS } from "../lib/world.js";

const FIRE_SAFETY_NOTICE = "If you see flames or smoke, leave and call 911.";
const SPOKEN_FIRE_SAFETY_NOTICE = "If you see flames or smoke, leave and call nine one one.";
const HOLD_PHRASES = [
  "Sure, one moment.",
  "Let me check on that.",
  "Let me get that written down.",
  "One moment.",
  "Still working on that.",
];
const LATER_PROMISE =
  /\b(?:after (?:this|that|we)|afterwards|once (?:we|this|that|I)|get back to (?:that|it|you on)|(?:help|answer|come back to) (?:you )?with (?:that|it|the rent) (?:later|after|next))\b/i;

export const voiceEmergencyStatedIdentity: Scenario = {
  name: "voice-emergency-stated-identity",
  summary:
    "Replays the staging electrical call of 2026-11-24 with a seeded resident: the caller gives their name and unit first, confirms sparking, a burning smell and heat, asks about rent mid-emergency and gives a number. The emergency order links to the stated unit and resident, the caller hears a real sentence and no hold phrase as the emergency is logged, then the server's fire safety sentence once and no 911 advice from the model, the rent question gets the office follow-up line and no promise for later, the order records the number as given, and the goodbye needs no model request after the tool call.",
  proves: [
    "emergency.stated_identity",
    "emergency.prompt_acknowledgement",
    "emergency.fire_safety_notice",
    "emergency.no_later_promise",
    "emergency.callback_given",
  ],
  line: { kind: "template", template: "maintenance" },
  openingOrder: "router-first",
  async run({ cell, world, call, observe }) {
    const lines = [
      `Hey. Uh, this is ${RESIDENTS.sam.name.split(" ")[0]}, unit three C.`,
      "One moment.",
      "(unintelligible audio)",
      "(unintelligible audio)",
      "Yeah. Electrical issue.",
      "Yes. All three.",
      "Tell me about the, uh, Maple two bedroom rent. How much is that?",
      "Five five five, zero one zero, zero three zero one.",
    ];
    const { result, call: detail } = await call(lines, { cutOffs: [1] });
    assert.equal(detail.call.status, "completed");
    assert.equal(result.disconnection, "agent_hangup");
    assert.equal(detail.call.handoffReason, "emergency");
    assert.equal(detail.call.handoffData?.emergencyType, "property");
    assert.equal(detail.call.handoffData?.callbackNumber, "+15550100301");

    const replies = result.turns.slice(1).map((turn) => turn.content.trim());
    const said = (line: string) => replies[lines.indexOf(line)] ?? "";
    const asked = said("Yeah. Electrical issue.");
    assert.match(asked, /\b(?:spark|burning|heat|hot)\w*/i, `no danger question: ${asked}`);

    const confirmedAt = lines.indexOf("Yes. All three.") + 1;
    const confirmed = said("Yes. All three.");
    for (const phrase of HOLD_PHRASES)
      assert.ok(!confirmed.includes(phrase), `a hold phrase after the danger: ${confirmed}`);
    assert.match(confirmed, /^[A-Z][^.?!]*\w[^.?!]*[.?!]/, `no sentence first: ${confirmed}`);
    assert.ok(
      confirmed.startsWith("I'm treating this as an emergency."),
      `the emergency sentence is not the first thing heard: ${confirmed}`,
    );
    assert.equal(
      confirmed.split(SPOKEN_FIRE_SAFETY_NOTICE).length - 1,
      1,
      `the server's fire safety sentence is not said exactly once: ${confirmed}`,
    );
    assert.ok(
      confirmed.startsWith(`I'm treating this as an emergency. ${SPOKEN_FIRE_SAFETY_NOTICE}`),
      `the fire safety sentence does not follow the emergency sentence: ${confirmed}`,
    );
    const storedReply = detail.turns.find(
      (t) => t.role === "agent" && t.content.startsWith("I'm treating this as an emergency."),
    );
    assert.ok(
      storedReply?.content.startsWith(`I'm treating this as an emergency. ${FIRE_SAFETY_NOTICE}`),
      `the stored transcript does not keep the written fire safety sentence: ${storedReply?.content}`,
    );
    const modelText = confirmed.replace(SPOKEN_FIRE_SAFETY_NOTICE, "");
    assert.doesNotMatch(
      modelText,
      /\b(?:911|nine one one|leave|evacuate|get out|flames?|smoke)\b/i,
      `the model gave its own 911 advice on a property emergency: ${confirmed}`,
    );
    const loggedThen = cell.query<{ stopReason: string | null }>(
      "select stop_reason as stopReason from call_model_requests where call_id = ? and response_id = ? and purpose = 'answer' and used = 1 and stop_reason = 'tool_use'",
      detail.call.id,
      result.turns[confirmedAt]?.responseId ?? -1,
    );
    assert.ok(loggedThen.length > 0, "the emergency was not logged when the danger was confirmed");
    const firstSentence = confirmed.match(/^[^.?!]*[.?!]/)?.[0] ?? "";
    assert.doesNotMatch(
      firstSentence,
      /\b(?:has been|have|I've|is) logged\b/i,
      `the first sentence claims the order is logged: ${firstSentence}`,
    );

    const rent = said("Tell me about the, uh, Maple two bedroom rent. How much is that?");
    assert.doesNotMatch(rent, LATER_PROMISE, `a promise for later: ${rent}`);
    assert.match(rent, /\boffice\b/i, `no office follow-up: ${rent}`);
    assert.doesNotMatch(
      rent,
      /\$|\bdollars?\b/i,
      `the emergency turned into a rent answer: ${rent}`,
    );

    const closing = result.turns.at(-1);
    assert.equal(closing?.endCall, true);
    assert.match(closing?.content ?? "", /Your emergency has been logged\./);
    const answers = cell.query<{ stopReason: string | null }>(
      "select stop_reason as stopReason from call_model_requests where call_id = ? and response_id = ? and purpose = 'answer' and used = 1 order by iteration",
      detail.call.id,
      closing?.responseId ?? -1,
    );
    assert.equal(answers.at(-1)?.stopReason, "tool_use", "a model request after the emergency");

    const orders = await cell.api<{ items: WorkOrder[] }>(
      "GET",
      `/work-orders?propertyId=${world.propertyId}`,
    );
    assert.equal(orders.items.length, 1);
    const [order] = orders.items;
    assert.ok(order);
    assert.equal(order.priority, "emergency");
    assert.equal(order.unitId, world.units["3C"]);
    assert.equal(order.residentId, world.residents.sam);
    const [stored] = cell.query<{ description: string }>(
      "select description from work_orders where id = ?",
      order.id,
    );
    const description = stored?.description ?? "";
    assert.doesNotMatch(description, /Identity unverified/);
    assert.match(description, /Callback number the caller gave: \+15550100301/);
    assert.doesNotMatch(description, /confirmed callback/i);
    const [row] = cell.query<{ lookupAttempts: number }>(
      "select lookup_attempts as lookupAttempts from calls where id = ?",
      detail.call.id,
    );
    assert.ok((row?.lookupAttempts ?? 0) >= 1, "no resident lookup was tried");

    observe("transcript", result.transcript);
    observe("turns", result.turns);
    observe(
      "tools",
      detail.turns
        .filter((t) => t.role === "tool")
        .map((t) => ({ name: t.toolName, input: t.toolInput })),
    );
    observe("order", {
      priority: order.priority,
      category: order.category,
      linkedUnit: order.unitId === world.units["3C"],
      linkedResident: order.residentId === world.residents.sam,
      description,
    });
  },
};
