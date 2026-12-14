import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelRequestLedger, type ModelRequestRecord } from "../../src/agent/physical-call.js";
import { createModelProvider } from "../../src/agent/providers.js";
import type { CallContext } from "../../src/agent/types.js";
import { ClaudeVoiceAgentFactory } from "../../src/agent/voice-agent.js";
import type { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import type { Db } from "../../src/db/client.js";
import { searchDocuments } from "../../src/documents/search.js";
import { ClaudeTriageRunner } from "../../src/triage/runner.js";

vi.mock("../../src/documents/search.js", () => ({ searchDocuments: vi.fn() }));

const db = {} as Db;
const log = pino({ level: "silent" });
const now = new Date("2026-11-02T15:04:00Z");
const chunkId = "11111111-1111-1111-1111-111111111111";
const documentId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const quote = "Water heater failures are the landlord's responsibility.";

function context(): CallContext {
  return {
    callId: "call_1",
    identityEpoch: "epoch-test",
    orgId: "org_1",
    channel: "voice",
    profile: profileFor("voice"),
    property: {
      id: "prop_1",
      orgId: "org_1",
      name: "Maple Court",
      address: "100 Maple St",
      phoneNumber: "+15550001000",
      timezone: "America/New_York",
      emergencyContactPhone: null,
      fireSafetyNoticeEnabled: true,
      fireSafetyNoticeText: null,
      notes: null,
      createdAt: now,
      updatedAt: now,
    },
    resident: null,
    unit: null,
    openWorkOrders: [],
    recognition: { tier: "anonymous", reason: "disabled" },
    callerVerified: false,
    priorTurns: [],
    fromNumber: null,
    startedAt: now,
  };
}

function sse(events: object[]): Response {
  return new Response(
    events
      .map(
        (event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}

function turn(
  blocks: Array<
    { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown }
  >,
): Response {
  const events: object[] = [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "test-model",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 13,
          output_tokens: 0,
          cache_read_input_tokens: 7,
          cache_creation_input_tokens: 2,
        },
      },
    },
  ];
  for (const [index, block] of blocks.entries()) {
    if (block.type === "text") {
      events.push({
        type: "content_block_start",
        index,
        content_block: { type: "text", text: "" },
      });
      events.push({
        type: "content_block_delta",
        index,
        delta: { type: "text_delta", text: block.text },
      });
    } else {
      events.push({
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
      });
      const json = JSON.stringify(block.input);
      const split = Math.floor(json.length / 2);
      for (const partial_json of [json.slice(0, split), json.slice(split)])
        events.push({
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json },
        });
    }
    events.push({ type: "content_block_stop", index });
  }
  events.push({
    type: "message_delta",
    delta: {
      stop_reason: blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
      stop_sequence: null,
    },
    usage: { output_tokens: 5 },
  });
  events.push({ type: "message_stop" });
  return sse(events);
}

function toolTurn(calls: Array<{ id: string; name: string; input: unknown }>): Response {
  return turn(calls.map((call) => ({ type: "tool_use", ...call })));
}

function textTurn(text: string): Response {
  return turn([{ type: "text", text }]);
}

function fakeHttp(responses: Response[]) {
  const requests: Array<{ url: string; body: { messages: unknown[] } }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      requests.push({ url, body: JSON.parse(String(init.body)) });
      const response = responses.shift();
      if (!response) throw new Error("Unexpected model request");
      return response;
    }),
  );
  return requests;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("anthropic provider with real agents over fake HTTP", () => {
  const provider = () =>
    createModelProvider({
      TANGERINE_LLM_PROVIDER: "anthropic",
      ANTHROPIC_API_KEY: "test-key",
    });
  const agent = () =>
    new ClaudeVoiceAgentFactory({
      provider: provider(),
      db,
      callStore: {
        runWithIdentityEpoch: async <T>(_id: string, _epoch: string, fn: () => T): Promise<T> =>
          fn(),
      } as CallStore,
      model: "test-model",
    }).create(context(), log);

  it.each([
    { status: 429, attempts: 3, retryable: true, type: "rate_limit_error" },
    { status: 401, attempts: 1, retryable: false, type: "authentication_error" },
  ])(
    "classifies HTTP $status after $attempts SDK attempts",
    async ({ status, attempts, retryable, type }) => {
      const requests = fakeHttp(
        Array.from(
          { length: attempts },
          () =>
            new Response(
              JSON.stringify({ type: "error", error: { type, message: "test error" } }),
              {
                status,
                headers: { "content-type": "application/json", "retry-after-ms": "1" },
              },
            ),
        ),
      );
      const adapter = provider();
      let failure: unknown;
      try {
        await adapter
          .stream({
            model: "test-model",
            max_tokens: 100,
            messages: [{ role: "user", content: "Help" }],
          })
          .finalMessage();
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({ status });
      expect(adapter.classifyError(failure)).toEqual({ retryable, aborted: false });
      expect(requests).toHaveLength(attempts);
    },
  );

  it("recovers from a rate limit when the SDK retry succeeds", async () => {
    const requests = fakeHttp([
      new Response(
        JSON.stringify({
          type: "error",
          error: { type: "rate_limit_error", message: "slow down" },
        }),
        { status: 429, headers: { "content-type": "application/json", "retry-after-ms": "1" } },
      ),
      textTurn("Hello."),
    ]);
    const message = await provider()
      .stream({
        model: "test-model",
        max_tokens: 100,
        messages: [{ role: "user", content: "Help" }],
      })
      .finalMessage();
    expect(message.content).toMatchObject([{ type: "text", text: "Hello." }]);
    expect(requests).toHaveLength(2);
  });

  it("logs each model call's timing, retries and tokens without caller words, tool arguments or answers", async () => {
    fakeHttp([
      new Response(
        JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "busy" } }),
        { status: 529, headers: { "content-type": "application/json", "retry-after-ms": "1" } },
      ),
      toolTurn([{ id: "call_a", name: "dial_vendor", input: { who: "private plumber note" } }]),
      textTurn("Private answer text."),
    ]);
    const lines: string[] = [];
    const log = pino({}, { write: (line: string) => lines.push(line) }).child({ responseId: 4 });
    const agent = new ClaudeVoiceAgentFactory({
      provider: provider(),
      db,
      callStore: {
        runWithIdentityEpoch: async <T>(_id: string, _epoch: string, fn: () => T): Promise<T> =>
          fn(),
      } as CallStore,
      model: "test-model",
    }).create(context(), log);
    for await (const _event of agent.respond("Private caller words", {
      signal: new AbortController().signal,
      clock: { receivedAt: performance.now(), log },
    })) {
    }
    const records = lines.map((line) => JSON.parse(line));
    const calls = records.filter((record) => record.msg === "model call");
    expect(calls).toEqual([
      expect.objectContaining({
        responseId: 4,
        iteration: 0,
        startMs: expect.any(Number),
        firstEventMs: expect.any(Number),
        firstTokenMs: expect.any(Number),
        firstTextMs: null,
        durationMs: expect.any(Number),
        stopReason: "tool_use",
        outcome: "ok",
        retries: 1,
        inputTokens: 13,
        outputTokens: 5,
        cacheReadTokens: 7,
        cacheWriteTokens: 2,
        modelMessageId: "msg_1",
      }),
      expect.objectContaining({
        responseId: 4,
        iteration: 1,
        firstTextMs: expect.any(Number),
        stopReason: "end_turn",
        retries: 0,
      }),
    ]);
    expect(records).toContainEqual(
      expect.objectContaining({
        msg: "model tool call started",
        responseId: 4,
        tool: "dial_vendor",
        atMs: expect.any(Number),
      }),
    );
    const text = lines.join("\n");
    for (const secret of ["Private caller words", "private plumber note", "Private answer text"])
      expect(text).not.toContain(secret);
  });

  it("hands one stored row per model request with timings and usage but no conversation text", async () => {
    fakeHttp([
      toolTurn([{ id: "call_a", name: "dial_vendor", input: { who: "private plumber note" } }]),
      textTurn("Private answer text."),
    ]);
    const rows: ModelRequestRecord[] = [];
    const log = pino({ level: "silent" });
    const agent = new ClaudeVoiceAgentFactory({
      provider: provider(),
      db,
      callStore: {
        runWithIdentityEpoch: async <T>(_id: string, _epoch: string, fn: () => T): Promise<T> =>
          fn(),
      } as CallStore,
      model: "test-model",
    }).create(context(), log);
    const events = [];
    for await (const event of agent.respond("Private caller words", {
      signal: new AbortController().signal,
      clock: {
        receivedAt: performance.now(),
        log,
        responseId: 7,
        ledger: new ModelRequestLedger((row) => rows.push(row)),
      },
    }))
      events.push(event);
    expect(rows).toEqual([
      expect.objectContaining({
        responseId: 7,
        iteration: 0,
        purpose: "answer",
        raceId: null,
        used: true,
        outcome: "ok",
        stopReason: "tool_use",
        firstTextMs: null,
        inputTokens: 13,
        outputTokens: 5,
        cacheReadTokens: 7,
        cacheWriteTokens: 2,
        usageStatus: "complete",
      }),
      expect.objectContaining({
        responseId: 7,
        iteration: 1,
        purpose: "answer",
        outcome: "ok",
        stopReason: "end_turn",
        firstTextMs: expect.any(Number),
      }),
    ]);
    for (const row of rows) {
      expect(row.firstEventMs).toBeGreaterThanOrEqual(row.startMs);
      expect(row.endMs).toBeGreaterThanOrEqual(row.firstEventMs ?? row.startMs);
    }
    expect(rows[1]?.startMs).toBeGreaterThanOrEqual(rows[0]?.endMs ?? 0);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "tool",
        name: "dial_vendor",
        durationMs: expect.any(Number),
      }),
    );
    const stored = JSON.stringify(rows);
    for (const secret of ["Private caller words", "private plumber note", "Private answer text"])
      expect(stored).not.toContain(secret);
  });

  it("streams text and round-trips multiple tool calls in order", async () => {
    const requests = fakeHttp([
      toolTurn([
        { id: "call_a", name: "dial_vendor", input: { who: "plumber" } },
        { id: "call_b", name: "end_call", input: { reason: "later" } },
      ]),
      textTurn("I will check that for you."),
    ]);
    const events = [];
    for await (const event of agent().respond("Help", { signal: new AbortController().signal }))
      events.push(event);
    expect(events).toMatchObject([
      { type: "tool", name: "dial_vendor", isError: true },
      { type: "tool", name: "end_call", isError: true },
      { type: "text", delta: "I will check that for you." },
    ]);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(requests[0]?.body).toMatchObject({ model: "test-model", stream: true });
    expect(requests[1]?.body.messages.slice(-2)).toMatchObject([
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "call_a", name: "dial_vendor", input: { who: "plumber" } },
          { type: "tool_use", id: "call_b", name: "end_call", input: { reason: "later" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_a", is_error: true },
          { type: "tool_result", tool_use_id: "call_b", is_error: true },
        ],
      },
    ]);
  });
  it("runs triage searches and submits a cited decision", async () => {
    vi.mocked(searchDocuments).mockResolvedValue([
      {
        chunkId,
        documentId,
        documentTitle: "Policy",
        documentKind: "policy",
        propertyId: null,
        content: quote,
        rank: 0.5,
      },
    ]);
    const submission = {
      category: "plumbing",
      urgency: "urgent",
      responsibility: "landlord",
      summary: "No hot water.",
      recommended_action: "Dispatch a plumber.",
      requires_vendor: true,
      vendor_trade: "plumber",
      citations: [{ chunk_id: chunkId, quote }],
      confidence: 0.85,
      work_order_title: "Inspect water heater",
    };
    const requests = fakeHttp([
      toolTurn([
        { id: "search_a", name: "search_documents", input: { query: "water heater" } },
        { id: "search_b", name: "search_documents", input: { query: "hot water" } },
      ]),
      toolTurn([{ id: "submit", name: "submit_triage", input: submission }]),
    ]);
    const logs: Array<Record<string, unknown>> = [];
    const triageLog = pino(
      { level: "debug" },
      { write: (line: string) => logs.push(JSON.parse(line)) },
    );
    const runner = new ClaudeTriageRunner({
      provider: provider(),
      db,
      model: "test-model",
      log: triageLog,
    });
    const result = await runner.run({
      orgId: "org_1",
      propertyId: "prop_1",
      text: "No hot water",
      context: {},
    });
    expect(result).toMatchObject({
      category: "plumbing",
      model: "test-model",
      citations: [{ chunkId, documentId, quote }],
      raw: submission,
    });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.body).toMatchObject({ stream: true });
    expect(requests[1]?.body).toMatchObject({ stream: true });
    expect(searchDocuments).toHaveBeenCalledTimes(2);
    expect(logs.filter((entry) => entry.msg === "triage: model turn")).toEqual([
      expect.objectContaining({ inputTokens: 13, outputTokens: 5, cacheReadInputTokens: 7 }),
      expect.objectContaining({ inputTokens: 13, outputTokens: 5, cacheReadInputTokens: 7 }),
    ]);
    expect(requests[1]?.body.messages.slice(-2)).toMatchObject([
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "search_a" },
          { type: "tool_use", id: "search_b" },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "search_a", content: expect.stringContaining(quote) },
          { type: "tool_result", tool_use_id: "search_b", content: expect.stringContaining(quote) },
        ],
      },
    ]);
  });

  it("aborts an in-flight voice stream without another request", async () => {
    let aborted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const signal = init.signal as AbortSignal;
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                [
                  {
                    type: "message_start",
                    message: {
                      id: "msg_1",
                      type: "message",
                      role: "assistant",
                      model: "test-model",
                      content: [],
                      stop_reason: null,
                      stop_sequence: null,
                      usage: { input_tokens: 13, output_tokens: 0 },
                    },
                  },
                  {
                    type: "content_block_start",
                    index: 0,
                    content_block: { type: "text", text: "" },
                  },
                  {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: "Checking now. " },
                  },
                  { type: "content_block_stop", index: 0 },
                ]
                  .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
                  .join(""),
              ),
            );
            signal.addEventListener(
              "abort",
              () => {
                aborted = true;
                controller.error(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
          },
        });
        return new Response(body);
      }),
    );
    const ac = new AbortController();
    const events = [];
    for await (const event of agent().respond("Help", { signal: ac.signal })) {
      events.push(event);
      ac.abort();
    }
    expect(events).toMatchObject([{ type: "text" }]);
    expect(aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
