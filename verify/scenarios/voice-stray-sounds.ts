import assert from "node:assert/strict";
import type { Scenario } from "../lib/scenario.js";
import { RESIDENTS } from "../lib/world.js";

const APOLOGY = /\b(?:sorry|apologi[sz]e|missed|didn.?t catch|did not catch|confusion)\b/i;
const HOLD_PHRASES = [
  "Sure, one moment.",
  "Let me check on that.",
  "Let me get that written down.",
  "One moment.",
  "Still working on that.",
];
const holdPhrases = (reply: string) =>
  HOLD_PHRASES.filter((phrase) => reply.includes(phrase)).length;

export const voiceStraySounds: Scenario = {
  name: "voice-stray-sounds",
  summary:
    "On a maintenance line, noise and a bare okay cut the agent off mid-question and it asks the question again; unintelligible audio after a finished question gets a neutral re-ask, then a different one; the agent never apologizes. A second call replays the staging lights call: its first reply is held until the hold phrase is said, and a fragment over that hold phrase and a sorry listed before the agent turn it cut off get the next question with no apology and no second hold phrase, the work order holds only what the caller said, backchannels and the closing stay out of its note, and the farewell is spoken straight from end_call.",
  proves: [
    "voice.turn.stray_sound",
    "voice.turn.hold_phrase_overlap",
    "voice.end_call.direct_farewell",
    "voice.work_order.stated_only",
  ],
  line: { kind: "template", template: "maintenance" },
  openingOrder: "router-first",
  async run({ cell, call, observe }) {
    const { result, call: detail } = await call(
      [
        "Hi, the pipe under my kitchen sink is leaking.",
        "(unintelligible audio)",
        "Okay.",
        "It is a slow drip into a bowl.",
        "(unintelligible audio)",
        "(unintelligible audio)",
      ],
      { cutOffs: [1, 2] },
    );
    assert.equal(detail.call.status, "completed");
    const replies = result.turns.slice(1).map((turn) => turn.content.trim());
    assert.equal(replies.length, 6);
    const agent = result.transcript.filter((u) => u.role === "agent").map((u) => u.content);
    assert.ok(!/[.?!]\s*$/.test(agent[1] ?? "."), "the first question is cut off");
    assert.ok(!/[.?!]\s*$/.test(agent[2] ?? "."), "the repeated question is cut off");
    for (const index of [1, 2, 4, 5]) {
      const reply = replies[index] ?? "";
      assert.doesNotMatch(reply, APOLOGY, `reply ${index} apologizes: ${reply}`);
      assert.match(reply, /\?$/, `reply ${index} asks nothing: ${reply}`);
    }
    assert.notEqual(replies[5], replies[4]);
    observe("transcript", result.transcript);
    observe(
      "workflows",
      detail.workflowSwitches.map((s) => s.toWorkflowId),
    );

    const lights = await call(
      [
        "Hi, this is Dana Reyes in unit 2B. My bedroom light is out.",
        "Is that",
        "Sorry.",
        "It's the kitchen, the bedroom and the living room. They went out yesterday.",
        "No.",
        "Okay. That's all. Thank you.",
      ],
      {
        from: RESIDENTS.dana.phone,
        heldModelReply: {
          fixtureKey: "f4c3aa417de7cac3ef2cc3230dfcff07",
          responseId: 1,
          releaseOnPrefix: "One moment. ",
        },
        holdCuts: [1],
        lateCallers: [2],
      },
    );
    assert.equal(lights.call.call.status, "completed");
    assert.equal(lights.result.disconnection, "agent_hangup");
    const said = lights.result.turns.map((turn) => turn.content.trim());
    assert.equal(lights.result.transcript[2]?.content, "One moment. ");
    assert.equal(holdPhrases(said[2] ?? ""), 0, `a second hold phrase: ${said[2]}`);
    for (const index of [2, 3]) {
      const reply = said[index] ?? "";
      assert.doesNotMatch(reply, APOLOGY, `reply ${index} apologizes: ${reply}`);
      assert.match(reply, /\?$/, `reply ${index} asks nothing: ${reply}`);
    }
    for (const reply of said)
      assert.ok(holdPhrases(reply) <= 1, `more than one hold phrase in: ${reply}`);
    const lightTurns = lights.call.turns;
    const farewell = lightTurns.findLast((turn) => turn.toolName === "end_call")?.toolInput as
      | { farewell?: string }
      | undefined;
    assert.ok(farewell?.farewell, "end_call ran with a farewell");
    assert.equal(lights.result.turns.at(-1)?.endCall, true);
    assert.equal(said.at(-1), farewell.farewell.trim());
    const lastResponse = lights.result.turns.at(-1)?.responseId ?? -1;
    const answers = cell.query<{ stopReason: string | null }>(
      "select stop_reason as stopReason from call_model_requests where call_id = ? and response_id = ? and purpose = 'answer' and used = 1 order by iteration",
      lights.call.call.id,
      lastResponse,
    );
    assert.equal(answers.at(-1)?.stopReason, "tool_use", "no model request after end_call");
    assert.equal(lights.call.workOrders.length, 1);
    const [order] = lights.call.workOrders;
    assert.ok(order);
    assert.equal(order.category, "electrical");
    const lightOrder = lightTurns.find((turn) => turn.toolName === "create_work_order")
      ?.toolInput as { description?: string } | undefined;
    assert.ok(lightOrder?.description);
    const asked = lights.result.transcript.some(
      (u) => u.role === "agent" && /\b(?:spark|burning|heat|hot)\w*/i.test(u.content),
    );
    if (!asked)
      assert.doesNotMatch(
        lightOrder.description,
        /\b(?:no|not|without)\b[^.]*\b(?:spark|burning|smell|heat|hot)\w*/i,
        `an unasked absence in the order: ${lightOrder.description}`,
      );
    assert.deepEqual(
      cell.query("select body from work_order_notes where call_id = ?", lights.call.call.id),
      [],
    );
    const stored = cell.query<{ description: string }>(
      "select description from work_orders where call_id = ?",
      lights.call.call.id,
    );
    assert.equal(stored.length, 1);
    assert.doesNotMatch(stored[0]?.description ?? "", /Caller said after the request was logged/);
    observe("lightsTranscript", lights.result.transcript);
    observe("lightsTurns", lights.result.turns);
    observe("lightsOrder", {
      category: order.category,
      priority: order.priority,
      asked,
      description: lightOrder.description,
    });
  },
};
