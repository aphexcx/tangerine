import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { CallStore } from "../../src/calls/store.js";
import {
  parseHistoryBoundary,
  type RetellUtterance,
  reanchorRetellBoundary,
} from "../../src/channels/history-boundary.js";
import { calls, callWorkflows } from "../../src/db/schema.js";
import { resolveLineRevision } from "../../src/lines/config.js";
import {
  retellSwitchBoundary,
  transitionWorkflow,
  WorkflowSelectionError,
} from "../../src/lines/workflow-state.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const store = new CallStore(db);
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Scenario = "opening" | "second" | "revised" | "shortened" | "reanchored";
const WORKFLOWS = ["report_repair", "request_status", "document_answers"] as const;

async function start() {
  const { orgId, propertyId } = await seedOrg(db);
  const call = await store.createTextCall({
    orgId,
    propertyId,
    provider: "web",
    providerCallId: "switch-boundary",
    channel: "web_chat",
    fromNumber: null,
    toNumber: null,
    recognition: { tier: "anonymous", reason: "not_recognized" },
  });
  const revision = resolveLineRevision(undefined, propertyId);
  await db
    .update(calls)
    .set({
      sessionConfigSnapshot: JSON.stringify({ kind: "configured", revision }),
      historyBoundary: '{"version":1,"kind":"fresh"}',
    })
    .where(eq(calls.id, call.id));
  const epoch = await store.ensureIdentityEpoch(call.id);
  return { callId: call.id, orgId, propertyId, epoch };
}

function exchange(next: () => number, label: string, trailingCallers: number): RetellUtterance[] {
  const turns: RetellUtterance[] = [];
  for (let i = Math.floor(next() * 3); i > 0; i -= 1)
    turns.push(
      { role: "user", content: `${label} caller ${i}` },
      { role: "agent", content: `${label} agent ${i}` },
    );
  for (let i = 0; i < trailingCallers; i += 1)
    turns.push({ role: "user", content: `${label} entry ${i + 1}` });
  return turns;
}

async function persist(
  callId: string,
  epoch: string,
  transcript: readonly RetellUtterance[],
  next: () => number,
) {
  for (const turn of transcript) {
    if (next() < 0.3)
      await store.appendTurn(
        callId,
        {
          role: "tool",
          content: "tool result",
          toolName: "search_documents",
          toolOutput: { output: "tool result", isError: false },
        },
        undefined,
        epoch,
      );
    if (next() < 0.5)
      await store.appendTurn(
        callId,
        { role: turn.role === "user" ? "caller" : "agent", content: turn.content },
        undefined,
        epoch,
      );
  }
}

async function preview(
  callId: string,
  transcript: readonly RetellUtterance[],
  routingEmergencyDetected: boolean,
) {
  const [call] = await db.select().from(calls).where(eq(calls.id, callId));
  const [active] = await db.select().from(callWorkflows).where(eq(callWorkflows.callId, callId));
  const turns = await store.listTurns(callId);
  return retellSwitchBoundary({
    previous: parseHistoryBoundary(call?.historyBoundary),
    transcript,
    turns: turns.map(({ id, role, content }) => ({ id, role, content })),
    activeWorkflowId: active?.workflowId ?? null,
    routingEmergencyDetected,
  });
}

const reached: Record<string, number> = {};

async function switchAndCompare(
  input: Awaited<ReturnType<typeof start>>,
  epoch: string,
  workflowId: string,
  transcript: RetellUtterance[],
  routingEmergencyDetected = false,
) {
  const expected = await preview(input.callId, transcript, routingEmergencyDetected);
  const kind = expected.kind === "boundary" && expected.revision ? "revision" : expected.kind;
  reached[kind] = (reached[kind] ?? 0) + 1;
  const result = await transitionWorkflow(db, {
    callId: input.callId,
    orgId: input.orgId,
    propertyId: input.propertyId,
    expectedEpoch: epoch,
    workflowId,
    allowedCollectionIds: new Set(),
    retellTranscript: transcript,
    ...(routingEmergencyDetected ? { routingEmergencyDetected } : {}),
  }).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
  const [call] = await db.select().from(calls).where(eq(calls.id, input.callId));
  if (expected.kind === "boundary") {
    if (result instanceof Error) throw result;
    expect(call?.historyBoundary).toBe(JSON.stringify(expected.boundary));
    expect(result.historyRevision).toEqual(expected.revision);
    return result.epoch;
  }
  expect(result).toBeInstanceOf(WorkflowSelectionError);
  expect((result as WorkflowSelectionError).category).toBe(expected.kind);
  if (expected.kind === "history_mismatch")
    expect((result as WorkflowSelectionError).revision).toEqual(expected.revision);
  return null;
}

describe("the boundary a workflow switch writes", () => {
  const cases: { seed: number; scenario: Scenario; trailing: number }[] = [];
  for (const scenario of ["opening", "second", "revised", "shortened", "reanchored"] as const)
    for (let trailing = 1; trailing <= 5; trailing += 1)
      for (let seed = 0; seed < 4; seed += 1)
        cases.push({ seed: seed * 31 + trailing, scenario, trailing });

  it.each(cases)(
    "equals the pure preview: $scenario, $trailing trailing caller entries, seed $seed",
    async ({ seed, scenario, trailing }) => {
      const next = random(seed);
      const input = await start();
      const greeting: RetellUtterance = {
        role: "agent",
        content: "Thanks for calling. How can I help?",
      };
      const first = [
        greeting,
        ...exchange(next, "first", scenario === "opening" ? trailing : 1 + Math.floor(next() * 3)),
      ];
      await persist(input.callId, input.epoch, first, next);
      const opening = WORKFLOWS[Math.floor(next() * WORKFLOWS.length)] ?? "report_repair";
      const epoch = await switchAndCompare(input, input.epoch, opening, first);
      if (scenario === "opening" || epoch === null) return;
      const reply: RetellUtterance = { role: "agent", content: "Sure, what else?" };
      let transcript: RetellUtterance[] = [...first, reply, ...exchange(next, "second", trailing)];
      await persist(input.callId, epoch, transcript.slice(first.length), next);
      if (scenario === "revised") {
        const index = 1 + Math.floor(next() * (first.length - 1));
        transcript = transcript.map((turn, i) =>
          i === index ? { ...turn, content: `${turn.content} revised` } : turn,
        );
      }
      if (scenario === "shortened")
        transcript = transcript.slice(0, Math.max(1, first.length - 1 - Math.floor(next() * 2)));
      if (scenario === "reanchored") {
        const revisedFirst = first.map((turn, i) =>
          i === first.length - 1 ? { ...turn, content: `${turn.content} and more` } : turn,
        );
        transcript = [...revisedFirst, ...transcript.slice(first.length)];
        const [call] = await db.select().from(calls).where(eq(calls.id, input.callId));
        const tools = (await store.listTurns(input.callId)).filter((turn) => turn.role === "tool");
        const reanchored = reanchorRetellBoundary(
          parseHistoryBoundary(call?.historyBoundary),
          first,
          transcript,
          tools,
        );
        if (reanchored)
          await db
            .update(calls)
            .set({ historyBoundary: JSON.stringify(reanchored.boundary) })
            .where(eq(calls.id, input.callId));
      }
      const target = WORKFLOWS.find((workflow) => workflow !== opening) ?? "report_repair";
      const emergency = next() < 0.15;
      await switchAndCompare(
        input,
        epoch,
        emergency ? "emergencies" : target,
        transcript,
        emergency,
      );
    },
  );

  it("refuses a database boundary the same way the preview does", async () => {
    const input = await start();
    await db
      .update(calls)
      .set({ historyBoundary: '{"version":1,"kind":"db","afterSeq":-1}' })
      .where(eq(calls.id, input.callId));
    await switchAndCompare(input, input.epoch, "report_repair", [
      { role: "user", content: "first entry" },
    ]);
  });

  it("reached every outcome", () => {
    expect(reached.boundary).toBeGreaterThan(0);
    expect(reached.revision).toBeGreaterThan(0);
    expect(reached.history_mismatch).toBeGreaterThan(0);
    expect(reached.invalid_history_boundary).toBe(1);
  });
});
