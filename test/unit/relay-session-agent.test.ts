import type Anthropic from "@anthropic-ai/sdk";
import { APIUserAbortError } from "@anthropic-ai/sdk";
import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import type { ModelRequestRecord } from "../../src/agent/physical-call.js";
import { ClaudeVoiceAgentFactory } from "../../src/agent/voice-agent.js";
import type { CallStore, CallWithContext, NewTurn } from "../../src/calls/store.js";
import type { Db, Tx } from "../../src/db/client.js";
import {
  type Call,
  type CallTurn,
  calls as callsTable,
  type Property,
} from "../../src/db/schema.js";
import { createMetrics } from "../../src/metrics.js";
import type { OutboundMessage } from "../../src/twilio/relay/protocol.js";
import { RelaySession } from "../../src/twilio/relay/session.js";
import { mintRelayToken } from "../../src/twilio/relay/token.js";
import { installOtelMetrics } from "../fakes/otel-metrics.js";

vi.mock("../../src/documents/search.js", () => ({ searchDocuments: vi.fn() }));
vi.mock("../../src/webhooks/enqueue.js", () => ({ enqueueWebhookEvent: vi.fn(async () => 1) }));

import { searchDocuments } from "../../src/documents/search.js";

const log = pino({ level: "silent" });
const CALL_ID = "11111111-1111-4111-8111-111111111111";
const CALL_SID = "CA0000000000000000000000000000001";
const SECRET = "test_auth_token";
const now = new Date("2026-11-02T10:00:00Z");

function fixtureContext(): CallWithContext {
  const property: Property = {
    id: "22222222-2222-4222-8222-222222222222",
    orgId: "33333333-3333-4333-8333-333333333333",
    name: "Maple Court",
    address: "100 Maple St",
    phoneNumber: "+15550001000",
    timezone: "America/New_York",
    emergencyContactPhone: "+15550009999",
    fireSafetyNoticeEnabled: true,
    fireSafetyNoticeText: null,
    notes: null,
    createdAt: now,
    updatedAt: now,
  };
  const call: Call = {
    id: CALL_ID,
    orgId: property.orgId,
    propertyId: property.id,
    unitId: null,
    residentId: null,
    pmsIdentityStamp: null,
    lookupEvidence: null,
    lookupAttempts: 0,
    historyBoundary: null,
    identityEpoch: null,
    sessionConfigSnapshot: null,
    statedLeasingPreferences: null,
    recognizedResidentId: null,
    recognitionRejected: false,
    twilioCallSid: CALL_SID,
    provider: "twilio",
    providerCallId: CALL_SID,
    channel: "voice",
    smsNumberId: null,
    fromNumber: "+15551234567",
    toNumber: "+15550001000",
    direction: "inbound",
    status: "in_progress",
    triageStatus: "pending",
    reviewState: "unreviewed",
    triageAttempts: 0,
    triageNextAttemptAt: null,
    triageError: null,
    startedAt: now,
    lastActivityAt: now,
    endedAt: null,
    durationSeconds: null,
    recordingSid: null,
    recordingUrl: null,
    handoffReason: null,
    handoffData: null,
    pendingEmergencyCallback: false,
    generationLeaseId: null,
    generationLeaseExpiresAt: null,
    summary: null,
    createdAt: now,
    updatedAt: now,
  };
  return {
    call,
    property,
    resident: null,
    unit: null,
    openWorkOrders: [],
    recognition: { tier: "anonymous", reason: "not_recognized" },
  };
}

function fakeStore(db: Db) {
  let seq = 0;
  const ctx = fixtureContext();
  return {
    loadContext: vi.fn(async (_callId: string) => ctx),
    listTurns: vi.fn(async (_callId: string): Promise<CallTurn[]> => []),
    authorizeIdentity: vi.fn(async () => true),
    ensureIdentityEpoch: vi.fn(async () => "epoch-1"),
    runWithIdentityEpoch: async <T>(_id: string, _epoch: string, fn: () => T): Promise<T> => fn(),
    appendTurn: vi.fn(async (callId: string, turn: NewTurn): Promise<CallTurn> => {
      const row: CallTurn = {
        id: `turn-${seq}`,
        callId,
        seq,
        role: turn.role,
        content: turn.content,
        lang: turn.lang ?? null,
        interrupted: turn.interrupted ?? false,
        toolName: turn.toolName ?? null,
        toolInput: turn.toolInput ?? null,
        toolOutput: turn.toolOutput ?? null,
        durationMs: null,
        createdAt: now,
      };
      seq += 1;
      return row;
    }),
    truncateTurn: vi.fn(async (_turnId: string, _spoken: string) => undefined),
    recordHandoff: vi.fn(
      async (_callId: string, _reason: string, _data: Record<string, unknown> | null) => undefined,
    ),
    recordModelRequest: vi.fn(async (_callId: string, _row: ModelRequestRecord) => undefined),
    setResident: vi.fn(async () => undefined),
    recordEmergencyEscalation: vi.fn(
      async <W, D>(
        _callId: string,
        _fence: unknown,
        escalation: { write: (tx: Tx) => Promise<W>; disposition: (written: W) => D },
      ) => {
        const written = await db.transaction((tx) => escalation.write(tx));
        return { written, disposition: escalation.disposition(written) };
      },
    ),
  };
}

function gate() {
  let release: () => void = () => undefined;
  let entered: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  return {
    release,
    reached,
    async wait(): Promise<void> {
      entered();
      await opened;
    },
  };
}

function fakeDb(insertGate: ReturnType<typeof gate>) {
  const inserted: Record<string, unknown>[] = [];
  const handle = {
    select: () => ({
      from: (table: unknown) => {
        const rows = table === callsTable ? [{ id: CALL_ID, handoffData: null }] : [];
        const query: Promise<unknown[]> & Record<"where" | "orderBy" | "limit", () => unknown> =
          Object.assign(Promise.resolve(rows), {
            where: () => query,
            orderBy: () => query,
            limit: () => query,
          });
        return query;
      },
    }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        inserted.push(v);
        return { returning: async () => [{ ...v, id: "wo_1", createdAt: now, updatedAt: now }] };
      },
    }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      await insertGate.wait();
      return fn(handle);
    },
  };
  return { db: handle as unknown as Db, inserted };
}

const textBlock = (text: string): Anthropic.TextBlock => ({ type: "text", text, citations: null });
const toolUseBlock = (id: string, name: string, input: unknown): Anthropic.ToolUseBlock => ({
  type: "tool_use",
  id,
  name,
  input,
  caller: { type: "direct" },
});

type Scripted = {
  deltas: string[];
  content: Anthropic.ContentBlock[];
  stopReason: Anthropic.StopReason;
  error?: Error;
};

class FakeStream {
  constructor(
    private readonly script: Scripted,
    private readonly signal: AbortSignal | undefined,
  ) {}
  private checkAbort(): void {
    if (this.signal?.aborted) throw new APIUserAbortError();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<Anthropic.MessageStreamEvent> {
    for (const text of this.script.deltas) {
      this.checkAbort();
      yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } };
    }
    this.checkAbort();
    if (this.script.error) throw this.script.error;
  }
  async finalMessage(): Promise<Anthropic.Message> {
    this.checkAbort();
    return {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: this.script.content,
      stop_reason: this.script.stopReason,
      stop_sequence: null,
      stop_details: null,
      container: null,
      diagnostics: null,
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_creation: null,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        inference_geo: null,
        output_tokens_details: null,
        server_tool_use: null,
        service_tier: null,
        speed: null,
      },
    };
  }
  abort(): void {}
}

/**
 * Rejects a request the way the Messages API does when an assistant tool_use is not answered by a
 * tool_result in the next user message.
 */
function assertToolPairs(messages: Anthropic.MessageParam[]): void {
  messages.forEach((m, i) => {
    if (m.role !== "assistant" || typeof m.content === "string") return;
    for (const block of m.content) {
      if (block.type !== "tool_use") continue;
      const next = messages[i + 1];
      const answered =
        next?.role === "user" &&
        typeof next.content !== "string" &&
        next.content.some((b) => b.type === "tool_result" && b.tool_use_id === block.id);
      if (!answered) {
        throw new Error(
          `400 invalid_request_error: messages.${i}: tool_use ${block.id} has no tool_result in messages.${i + 1}`,
        );
      }
    }
  });
}

function build(scripts: Scripted[], db: Db) {
  if (!db.select) {
    db = {
      select: () => ({
        from: () => ({ where: async () => [{ id: CALL_ID, sessionConfigSnapshot: null }] }),
      }),
    } as unknown as Db;
  }
  const calls: Anthropic.MessageStreamParams[] = [];
  const anthropic = {
    messages: {
      stream(params: Anthropic.MessageStreamParams, opts?: { signal?: AbortSignal }) {
        assertToolPairs(params.messages);
        calls.push(params);
        const script = scripts.shift();
        if (!script) throw new Error("no scripted response left");
        return new FakeStream(script, opts?.signal);
      },
    },
  } as unknown as Anthropic;
  const store = fakeStore(db);
  const sent: OutboundMessage[] = [];
  const otel = installOtelMetrics();
  const metrics = createMetrics(otel.meter);
  const session = new RelaySession({
    socket: { send: (m) => sent.push(m), close: () => undefined },
    agentFactory: new ClaudeVoiceAgentFactory({
      anthropic,
      db,
      callStore: store as unknown as CallStore,
      model: "claude-opus-5-5",
    }),
    callStore: store,
    log,
    metrics,
    model: "claude-sonnet-5-5",
    relayTokenSecret: SECRET,
    firstHoldPhraseMs: 10_000,
  });
  return { session, sent, store, calls, otel };
}

const frame = (obj: Record<string, unknown>) => JSON.stringify(obj);
const SETUP = frame({
  type: "setup",
  sessionId: "VX1",
  accountSid: "AC1",
  callSid: CALL_SID,
  from: "+15551234567",
  to: "+15550001000",
  direction: "inbound",
  customParameters: { callId: CALL_ID, token: mintRelayToken(SECRET, CALL_ID, CALL_SID) },
});
const prompt = (text: string) =>
  frame({ type: "prompt", voicePrompt: text, lang: "en-US", last: true });
const interrupt = (utteranceUntilInterrupt: string) =>
  frame({ type: "interrupt", utteranceUntilInterrupt });

const endTurn = (text: string): Scripted => ({
  deltas: [text],
  content: [textBlock(text)],
  stopReason: "end_turn",
});

describe("RelaySession with ClaudeVoiceAgent", () => {
  it("sends and stores a space between the reply and farewell", async () => {
    const { session, sent, store } = build(
      [
        {
          deltas: ["Your request is saved."],
          content: [
            textBlock("Your request is saved."),
            toolUseBlock("tu_1", "end_call", {
              reason: "resolved",
              farewell: "Thanks for calling.",
              summary: null,
            }),
          ],
          stopReason: "tool_use",
        },
        endTurn("Thanks for calling."),
      ],
      {} as Db,
    );
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("that is all"));
    const spoken = sent.map((message) => (message.type === "text" ? message.token : "")).join("");
    expect(spoken).toBe("Your request is saved. Thanks for calling.");
    expect(store.appendTurn).toHaveBeenCalledWith(
      CALL_ID,
      expect.objectContaining({ role: "agent", content: spoken }),
      undefined,
      "epoch-1",
    );
  });

  it("stores each model request of a relay turn with its timings and no conversation text", async () => {
    const { session, store } = build(
      [
        {
          deltas: ["Your request is saved."],
          content: [
            textBlock("Your request is saved."),
            toolUseBlock("tu_1", "end_call", {
              reason: "resolved",
              farewell: "Thanks for calling.",
              summary: null,
            }),
          ],
          stopReason: "tool_use",
        },
        endTurn("Thanks for calling."),
      ],
      {} as Db,
    );
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("that is all"));
    await vi.waitFor(() => expect(store.recordModelRequest).toHaveBeenCalledTimes(1));
    const rows = store.recordModelRequest.mock.calls.map(([callId, row]) => {
      expect(callId).toBe(CALL_ID);
      return row;
    });
    expect(
      rows.map((row) => [row.purpose, row.iteration, row.used, row.outcome, row.stopReason]),
    ).toEqual([["answer", 0, true, "ok", "tool_use"]]);
    for (const row of rows) expect(row.endMs).toEqual(expect.any(Number));
    expect(JSON.stringify(rows)).not.toMatch(/saved|Thanks|that is all|resolved/);
  });

  it("keeps every tool_use answered when the caller interrupts during a tool", async () => {
    const search = gate();
    vi.mocked(searchDocuments).mockImplementation(async () => {
      await search.wait();
      return [];
    });
    const { session, sent, calls } = build(
      [
        {
          deltas: ["Checking the policy. "],
          content: [
            textBlock("Checking the policy. "),
            toolUseBlock("tu_1", "search_documents", { query: "pets" }),
          ],
          stopReason: "tool_use",
        },
        endTurn("Yes, I am here."),
      ],
      {} as unknown as Db,
    );
    await session.handleMessage(SETUP);
    const turn = session.handleMessage(prompt("what is the pet policy"));
    await search.reached;
    await session.handleMessage(interrupt("Checking the"));
    search.release();
    await turn;
    await session.handleMessage(prompt("hello? are you there"));
    expect(calls).toHaveLength(2);
    expect(calls[1]?.messages.slice(1)).toEqual([
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking the" },
          toolUseBlock("tu_1", "search_documents", { query: "pets" }),
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_1",
            content: "No matching documents.",
            is_error: false,
          },
          { type: "text", text: "hello? are you there" },
        ],
      },
    ]);
    expect(sent.map((m) => (m.type === "text" ? m.token : m.type))).toEqual([
      "Checking the policy. ",
      "Yes, I am here.",
      "",
    ]);
  });

  it("hands off the emergency when a new prompt arrives while escalate_emergency commits", async () => {
    const insert = gate();
    const { db, inserted } = fakeDb(insert);
    const { session, sent, store, calls } = build(
      [
        {
          deltas: ["Understood. "],
          content: [
            textBlock("Understood. "),
            toolUseBlock("tu_e", "escalate_emergency", {
              summary: "Gas smell in the kitchen.",
              category: null,
              emergency_type: "gas",
              callback_number: null,
            }),
          ],
          stopReason: "tool_use",
        },
        endTurn("never requested"),
      ],
      db,
    );
    await session.handleMessage(SETUP);
    const first = session.handleMessage(prompt("I smell gas"));
    await insert.reached;
    const second = session.handleMessage(prompt("hello?"));
    insert.release();
    await Promise.all([first, second]);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ priority: "emergency", category: "safety" });
    expect(calls).toHaveLength(1);
    const end = sent.find((m) => m.type === "end");
    expect(end?.type === "end" && JSON.parse(end.handoffData ?? "")).toEqual({
      summary: "Gas smell in the kitchen.\n\nIdentity unverified.",
      workOrderId: "wo_1",
      reason: "emergency",
      emergencyType: "gas",
      callbackNumber: null,
    });
    expect(store.recordHandoff).toHaveBeenCalledWith(
      CALL_ID,
      "emergency",
      {
        summary: "Gas smell in the kitchen.\n\nIdentity unverified.",
        workOrderId: "wo_1",
        emergencyType: "gas",
        callbackNumber: null,
      },
      undefined,
      "epoch-1",
    );
  });

  it("records first-token latency and turn errors once per turn", async () => {
    const ok = build([endTurn("Hello there. How can I help?")], {} as unknown as Db);
    await ok.session.handleMessage(SETUP);
    await ok.session.handleMessage(prompt("hi"));
    expect(
      await ok.otel.histogramCount("tangerine.llm.first_token", {
        model: "claude-sonnet-5-5",
      }),
    ).toBe(1);

    const failing = build(
      [
        {
          deltas: ["Let me"],
          content: [],
          stopReason: "end_turn",
          error: new Error("upstream 529"),
        },
      ],
      {} as unknown as Db,
    );
    await failing.session.handleMessage(SETUP);
    await failing.session.handleMessage(prompt("hi"));
    expect(await failing.otel.points("tangerine.llm.turn.errors")).toEqual([
      { attributes: { kind: "other" }, value: 1 },
    ]);
  });
});
