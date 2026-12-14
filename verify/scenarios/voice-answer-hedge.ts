import assert from "node:assert/strict";
import type { Scenario } from "../lib/scenario.js";

type Row = {
  purpose: string;
  raceId: string | null;
  used: number;
  outcome: string;
  responseId: number | null;
  iteration: number | null;
};

export const voiceAnswerHedge: Scenario = {
  name: "voice-answer-hedge",
  summary:
    "On a line named in RETELL_ANSWER_HEDGE_LINES, the first answering request sends nothing for 8 s; an identical second request answers, the first is abandoned, and both are stored as one race.",
  proves: ["voice.answer.hedge"],
  line: { kind: "template", template: "front_desk" },
  world: ["listings"],
  env: { RETELL_ANSWER_HEDGE_LINES: "line-verify", RETELL_OPENING_ROUTER: "false" },
  holdFirstModelResponseMs: 8000,
  async run({ cell, call, observe }) {
    const { result, call: detail } = await call([
      "Hi, do you have any two bedroom apartments available right now?",
      "Okay, thanks. That is all. Bye.",
    ]);
    assert.equal(detail.call.status, "completed");
    const rows = cell.query<Row>(
      "select purpose, race_id as raceId, used, outcome, response_id as responseId, iteration from call_model_requests where call_id = ? order by started_at, start_ms, id",
      detail.call.id,
    );
    const raced = rows.filter((row) => row.raceId !== null);
    assert.equal(raced.length, 2);
    const [held, hedge] = raced;
    assert.equal(held?.raceId, hedge?.raceId);
    assert.deepEqual(
      raced.map(({ purpose, used, outcome }) => [purpose, used, outcome]),
      [
        ["answer", 0, "discarded"],
        ["answer", 1, "ok"],
      ],
    );
    assert.notEqual(hedge?.responseId ?? null, null);
    assert.equal(held?.responseId, hedge?.responseId);
    assert.equal(hedge?.iteration, 0);
    assert.ok(rows.every((row) => row.raceId === null || row.raceId === held?.raceId));
    observe("transcript", result.transcript);
    observe(
      "tools",
      detail.turns.filter((t) => t.role === "tool").map((t) => t.toolName),
    );
    observe(
      "modelRequests",
      rows.map(({ purpose, raceId, used, outcome }) => [purpose, raceId !== null, used, outcome]),
    );
  },
};
