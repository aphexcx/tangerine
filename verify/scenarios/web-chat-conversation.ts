import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

const ORIGIN = "https://homes.example.com";
const FIRST = "Hi, my dishwasher stopped draining. How should I request maintenance?";
const SECOND = "It is not leaking. Can I report it here without giving my name?";
const FIRST_REPLY = "Thanks, I can log that for you here. What's your name and unit number?";
const SECOND_REPLY =
  "Yes, you can report it here without a name. The office may need your unit to follow up, though. Would you like to share your unit number?";
type Turn = { role: string; content: string };
type Transcript = { turns: Turn[]; status: string };

export const webChatConversation: Scenario = {
  name: "web-chat-conversation",
  summary:
    "A visitor sends two messages to the public chat widget and reads both replies from the stored conversation.",
  proves: ["web_chat.conversation"],
  line: { kind: "legacy" },
  env: { WEB_CHAT_ENABLED: "true" },
  async run({ cell, world, observe }) {
    const { key } = await cell.api<{ key: string }>("POST", "/widget-keys", {
      propertyId: world.propertyId,
      allowedOrigins: [ORIGIN],
      branding: { title: "Maple Court maintenance" },
    });
    const start = (origin: string) =>
      fetch(`${cell.url}/widget/v1/sessions`, {
        method: "POST",
        headers: {
          host: PUBLIC_HOST,
          origin,
          "x-tangerine-key": key,
          "content-type": "application/json",
        },
        body: "{}",
      });
    const forbidden = await start("https://unlisted.example.com");
    assert.equal(forbidden.status, 403);
    await forbidden.body?.cancel();
    const session = await start(ORIGIN);
    assert.equal(session.status, 200);
    const { sessionId, token } = (await session.json()) as { sessionId: string; token: string };
    const url = `${cell.url}/widget/v1/sessions/${sessionId}`;
    const headers = {
      host: PUBLIC_HOST,
      origin: ORIGIN,
      "x-tangerine-key": key,
      authorization: `Bearer ${token}`,
    };

    const storedReplies = () =>
      cell.query<{ count: number }>(
        "select count(*) as count from call_turns where call_id = ? and role = 'agent'",
        sessionId,
      )[0]?.count;
    for (const [index, text] of [FIRST, SECOND].entries()) {
      const accepted = await fetch(`${url}/messages`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      assert.equal(accepted.status, 202);
      assert.deepEqual(await accepted.json(), { accepted: true });
      const expectedReplies = index + 1;
      const deadline = Date.now() + 15_000;
      while ((storedReplies() ?? 0) < expectedReplies && Date.now() < deadline) {
        await setTimeout(50);
      }
      assert.equal(
        storedReplies(),
        expectedReplies,
        `expected a stored reply to widget message ${expectedReplies}`,
      );
    }
    const response = await fetch(`${url}/transcript`, { headers });
    assert.equal(response.status, 200);
    const transcript = (await response.json()) as Transcript;
    const visibleTurns = transcript.turns.map(({ role, content }) => ({ role, content }));
    assert.equal(transcript.status, "in_progress");
    assert.deepEqual(visibleTurns, [
      { role: "caller", content: FIRST },
      { role: "agent", content: FIRST_REPLY },
      { role: "caller", content: SECOND },
      { role: "agent", content: SECOND_REPLY },
    ]);
    const { call, turns } = await cell.api<{
      call: { id: string; channel: string; provider: string; propertyId: string; status: string };
      turns: Turn[];
    }>("GET", `/calls/${sessionId}`);
    const stored = {
      id: call.id,
      channel: call.channel,
      provider: call.provider,
      propertyId: call.propertyId,
      status: call.status,
    };
    assert.deepEqual(stored, {
      id: sessionId,
      channel: "web_chat",
      provider: "web",
      propertyId: world.propertyId,
      status: "in_progress",
    });
    assert.deepEqual(
      turns
        .filter(({ role }) => role === "caller" || role === "agent")
        .map(({ role, content }) => ({ role, content })),
      visibleTurns,
    );
    const [counts] = cell.query<{ calls: number; sessions: number }>(
      "select (select count(*) from calls) as calls, (select count(*) from widget_sessions) as sessions",
    );
    assert.equal(counts?.calls, 1);
    assert.equal(counts?.sessions, 1);
    observe("conversation", stored);
    observe("transcript", visibleTurns);
  },
};
