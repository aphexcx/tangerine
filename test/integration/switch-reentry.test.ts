import type Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeVoiceAgentFactory } from "../../src/agent/voice-agent.js";
import { CallStore } from "../../src/calls/store.js";
import { calls } from "../../src/db/schema.js";
import { LINE_TEMPLATES, validateLineRevision } from "../../src/lines/config.js";
import { RetellSession } from "../../src/retell/session.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const store = new CallStore(db);
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));
afterEach(() => vi.useRealTimers());

const CALLER = "PREVIEW_CALLER_PRIVATE I need some help please.";
const SPEECH = "PREVIEW_SPEECH_PRIVATE.";
const template = LINE_TEMPLATES.find((item) => item.id === "front_desk");
if (!template) throw new Error("Missing front desk template");
const candidates = template.workflows
  .filter(
    (workflow) =>
      workflow.enabled && !(workflow.kind === "builtin" && workflow.builtinId === "emergencies"),
  )
  .map((workflow) => workflow.id);
type Body = {
  system: { text: string }[];
  tools: Anthropic.Tool[];
  messages: Anthropic.MessageParam[];
};

async function opening(options: {
  select: string | null;
  speakFirst?: boolean;
  answerPieces?: string[];
  heard?: "filler" | "follow_up";
}) {
  const { orgId, propertyId } = await seedOrg(db);
  const call = await store.createRetellInbound({
    orgId,
    propertyId,
    providerCallId: "retell-preview",
    fromNumber: "+15550100001",
    toNumber: "+15550100002",
    startedAt: new Date(),
  });
  const revision = validateLineRevision(
    {
      schemaVersion: 1,
      lineId: "front-desk",
      propertyId,
      revision: 1,
      name: template?.name,
      template: { id: template?.id, version: template?.version },
      workflows: template?.workflows,
    },
    new Set(),
  );
  await db
    .update(calls)
    .set({ sessionConfigSnapshot: JSON.stringify({ kind: "configured", revision }) })
    .where(eq(calls.id, call.id));
  const epoch = await store.ensureIdentityEpoch(call.id);
  const requests: Body[] = [];
  const lines: Record<string, unknown>[] = [];
  let invocation = 0;
  const anthropic = {
    messages: {
      stream(params: Body) {
        requests.push(structuredClone(params));
        const index = invocation++;
        const select = index === 0 ? options.select : null;
        const speak = index === 0 ? options.speakFirst === true : true;
        const text = index === 0 ? SPEECH : "How can I help?";
        return {
          async *[Symbol.asyncIterator]() {
            if (!speak) return;
            for (const piece of index > 0 && options.answerPieces ? options.answerPieces : [text])
              yield { type: "content_block_delta", delta: { type: "text_delta", text: piece } };
          },
          async finalMessage() {
            if (index === 0 && options.heard) {
              const said = (phrase: string) =>
                frames.some((frame) => frame.content === `${phrase} `);
              await vi.waitFor(() => expect(said("One moment.")).toBe(true));
              if (options.heard === "follow_up")
                await vi.waitFor(() => expect(said("Still working on that.")).toBe(true));
            }
            return {
              id: `msg-${index}`,
              type: "message",
              role: "assistant",
              model: "test",
              stop_reason: select ? "tool_use" : "end_turn",
              content: [
                ...(speak ? [{ type: "text", text }] : []),
                ...(select
                  ? [
                      {
                        type: "tool_use",
                        id: `tool-${index}`,
                        name: "select_workflow",
                        input: { workflow_id: select },
                        caller: { type: "direct" },
                      },
                    ]
                  : []),
              ],
              usage: { input_tokens: 0, output_tokens: 0 },
            };
          },
          abort() {},
        };
      },
    },
  } as unknown as Anthropic;
  const frames: Record<string, unknown>[] = [];
  const retell = new RetellSession({
    callId: call.id,
    configured: true,
    identityEpoch: epoch,
    providerCallId: "retell-preview",
    store,
    ...(options.heard
      ? { firstHoldPhraseMs: 0, secondHoldPhraseMs: options.heard === "follow_up" ? 0 : 60_000 }
      : {}),
    log: pino({ level: "info" }, { write: (line: string) => lines.push(JSON.parse(line)) }),
    socket: {
      send(frame) {
        frames.push(frame);
      },
      close() {},
    },
    factory: new ClaudeVoiceAgentFactory({ anthropic, db, callStore: store, model: "test" }),
  });
  try {
    retell.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: CALLER }],
      }),
    );
    await vi.waitFor(() =>
      expect(frames.some((frame) => frame.content_complete === true)).toBe(true),
    );
  } finally {
    retell.stop({ reason: "shutdown" });
    await retell.drain();
  }
  return { requests, frames, lines };
}

describe("workflow re-entry", () => {
  it("sends the same post-switch request whichever hold phrase the caller heard", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-16T15:00:05Z") });
    const runs = [];
    for (const heard of [undefined, "filler", "follow_up"] as const) {
      await truncateAll(db);
      runs.push(await opening({ select: candidates[0] ?? null, ...(heard ? { heard } : {}) }));
    }
    const phrases = runs.map((run) =>
      run.frames
        .map((frame) => frame.content)
        .filter((content) => typeof content === "string" && /moment|Still working/.test(content)),
    );
    expect(phrases).toEqual([[], ["One moment. "], ["One moment. ", "Still working on that. "]]);
    for (const run of runs) {
      expect(run.requests).toHaveLength(2);
      expect(run.requests[1]).toEqual(runs[0]?.requests[1]);
      expect(JSON.stringify(run.requests[1]?.messages[0])).not.toMatch(/hold phrase/i);
    }
  });

  it("puts a space between the text said before a switch and the first text after it", async () => {
    const run = await opening({
      select: candidates[0] ?? null,
      speakFirst: true,
      answerPieces: ["", "How can", " I", "help?"],
    });
    const spoken = run.frames
      .filter((frame) => typeof frame.content === "string" && frame.content !== "")
      .map((frame) => String(frame.content));
    expect(spoken).toEqual([SPEECH, " How can", " I", "help?"]);
  });
});
