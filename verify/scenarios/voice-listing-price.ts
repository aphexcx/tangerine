import assert from "node:assert/strict";
import type { Scenario } from "../lib/scenario.js";

type Request = {
  responseId: number | null;
  iteration: number | null;
  workflowId: string | null;
  used: number;
  firstTextMs: number | null;
};

export const voiceListingPrice: Scenario = {
  name: "voice-listing-price",
  summary:
    "A caller's first words ask what a two bedroom costs. The router picks availability answers, and the first answering request, which holds the listings loaded on entry, speaks the rent from the published listing in a short answer that says fees apply on top, with no listing search first.",
  proves: ["voice.availability.loaded_listings"],
  line: { kind: "template", template: "front_desk" },
  openingOrder: "router-first",
  world: ["listings", "facts"],
  async run({ cell, call, observe }) {
    const { result, call: detail } = await call([
      "Hi, what does a two bedroom cost?",
      "Okay, thanks. That is all. Bye.",
    ]);
    assert.equal(detail.call.status, "completed");
    assert.deepEqual(
      detail.workflowSwitches.map((s) => s.toWorkflowId),
      ["availability_answers"],
    );
    const requests = cell.query<Request>(
      "select response_id as responseId, iteration, workflow_id as workflowId, used, first_text_ms as firstTextMs from call_model_requests where call_id = ? and purpose = 'answer' and used = 1 order by started_at, start_ms, id",
      detail.call.id,
    );
    const firstResponse = requests[0]?.responseId;
    const answering = requests.filter((r) => r.responseId === firstResponse);
    assert.equal(answering.length, 1, `${answering.length} answering requests ran`);
    assert.equal(answering[0]?.workflowId, "availability_answers");
    assert.equal(answering[0]?.iteration, 0);
    assert.notEqual(answering[0]?.firstTextMs ?? null, null);
    const loaded = (await cell.logs())
      .split("\n")
      .filter((line) => line.includes('"model call"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.callId === detail.call.id && line.iteration === 0);
    assert.equal(loaded[0]?.entryRead, "search_listings");
    const answer = result.turns[1];
    const words = (answer?.content ?? "")
      .replace(
        /^(?:(?:Sure, one moment|One moment|Still working on that|Just a moment longer)\.\s*)+/,
        "",
      )
      .split(/\s+/)
      .filter(Boolean);
    assert.match(answer?.content ?? "", /one thousand eight hundred fifty|eighteen fifty/i);
    assert.ok(words.length <= 45, `the answer has ${words.length} words`);
    assert.doesNotMatch(answer?.content ?? "", /sixty five|fifty dollar application/i);
    observe("transcript", result.transcript);
    observe(
      "tools",
      detail.turns.filter((t) => t.role === "tool").map((t) => [t.toolName, t.toolInput]),
    );
    observe(
      "answering",
      answering.map(({ firstTextMs, ...request }) => ({ ...request, spoke: firstTextMs !== null })),
    );
  },
};
