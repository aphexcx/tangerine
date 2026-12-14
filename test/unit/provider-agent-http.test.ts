import { trace } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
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

function sse(chunks: unknown[]): Response {
  return new Response(
    `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

function toolTurn(calls: Array<{ id: string; name: string; input: unknown }>): Response {
  return sse([
    {
      choices: [
        {
          delta: {
            reasoning_details: [
              {
                type: "reasoning.text",
                index: 0,
                id: "a",
                format: "f",
                text: "fir",
                signature: "sig",
              },
            ],
            tool_calls: calls.map((call, index) => ({
              index,
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.input) },
            })),
          },
          finish_reason: null,
        },
      ],
    },
    {
      choices: [
        {
          delta: {
            reasoning_details: [
              { type: "reasoning.text", index: 0, text: "st", signature: "nature" },
              { type: "reasoning.text", index: 0, id: "b", format: "f", text: "distinct" },
              {
                type: "reasoning.text",
                index: 0,
                id: "b",
                format: "other",
                text: "different format",
              },
              { type: "reasoning.encrypted", data: "second" },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: {
        prompt_tokens: 20,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 7 },
      },
    },
  ]);
}

function completionToolTurn(calls: Array<{ id: string; name: string; input: unknown }>): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            reasoning_details: [{ type: "reasoning.encrypted", data: "triage" }],
            tool_calls: calls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.input) },
            })),
          },
        },
      ],
      usage: {
        prompt_tokens: 20,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 7 },
      },
    }),
  );
}

function textTurn(text: string): Response {
  return sse([
    { choices: [{ delta: { content: text }, finish_reason: null }] },
    {
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 20,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 7 },
      },
    },
  ]);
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

describe.each(["openai", "openrouter"] as const)(
  "%s provider with real agents over fake HTTP",
  (name) => {
    const provider = () =>
      createModelProvider({
        TANGERINE_LLM_PROVIDER: name,
        OPENAI_API_KEY: "test-key",
        OPENROUTER_API_KEY: "test-key",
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
      expect(requests[0]?.url).toBe(
        name === "openai"
          ? "https://api.openai.com/v1/chat/completions"
          : "https://openrouter.ai/api/v1/chat/completions",
      );
      expect(requests[0]?.body).toMatchObject({
        model: "test-model",
        stream: true,
        stream_options: { include_usage: true },
      });
      const messages = requests[1]?.body.messages ?? [];
      if (name === "openrouter")
        expect(messages.at(-3)).toMatchObject({
          reasoning_details: [
            {
              type: "reasoning.text",
              index: 0,
              id: "a",
              format: "f",
              text: "first",
              signature: "signature",
            },
            { type: "reasoning.text", index: 0, id: "b", format: "f", text: "distinct" },
            {
              type: "reasoning.text",
              index: 0,
              id: "b",
              format: "other",
              text: "different format",
            },
            { type: "reasoning.encrypted", data: "second" },
          ],
        });
      expect(messages.slice(-3)).toMatchObject([
        {
          role: "assistant",
          tool_calls: [
            { id: "call_a", function: { name: "dial_vendor", arguments: '{"who":"plumber"}' } },
            { id: "call_b", function: { name: "end_call", arguments: '{"reason":"later"}' } },
          ],
        },
        { role: "tool", tool_call_id: "call_a", content: expect.stringMatching(/^Error: /) },
        { role: "tool", tool_call_id: "call_b", content: expect.stringMatching(/^Error: /) },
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
        completionToolTurn([
          { id: "search_a", name: "search_documents", input: { query: "water heater" } },
          { id: "search_b", name: "search_documents", input: { query: "hot water" } },
        ]),
        completionToolTurn([{ id: "submit", name: "submit_triage", input: submission }]),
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
      expect(requests[0]?.body).toMatchObject({ stream: false });
      expect(requests[1]?.body).toMatchObject({ stream: false });
      expect(searchDocuments).toHaveBeenCalledTimes(2);
      expect(logs.filter((entry) => entry.msg === "triage: model turn")).toEqual([
        expect.objectContaining({ inputTokens: 20, outputTokens: 5, cacheReadInputTokens: 7 }),
        expect.objectContaining({ inputTokens: 20, outputTokens: 5, cacheReadInputTokens: 7 }),
      ]);
      if (name === "openrouter")
        expect(requests[1]?.body.messages.at(-3)).toMatchObject({
          reasoning_details: [{ type: "reasoning.encrypted", data: "triage" }],
        });
      expect(requests[1]?.body.messages.slice(-3)).toMatchObject([
        { role: "assistant", tool_calls: [{ id: "search_a" }, { id: "search_b" }] },
        { role: "tool", tool_call_id: "search_a", content: expect.stringContaining(quote) },
        { role: "tool", tool_call_id: "search_b", content: expect.stringContaining(quote) },
      ]);
    });

    it("passes a provider retry deadline through triage", async () => {
      fakeHttp([new Response(null, { status: 429, headers: { "retry-after": "120" } })]);
      const before = Date.now();
      const runner = new ClaudeTriageRunner({ provider: provider(), db, model: "test-model", log });
      let failure: unknown;
      try {
        await runner.run({ orgId: "org_1", propertyId: "prop_1", text: "Help", context: {} });
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({ kind: "api", retryable: true });
      expect((failure as { retryAt: number }).retryAt).toBeGreaterThanOrEqual(before + 120_000);
    });

    it("omits token telemetry when voice and triage responses omit usage", async () => {
      const exporter = new InMemorySpanExporter();
      const tracing = new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter })],
      });
      expect(trace.setGlobalTracerProvider(tracing)).toBe(true);
      try {
        fakeHttp([
          sse([{ choices: [{ delta: { content: "Hello" }, finish_reason: "stop" }] }]),
          new Response(
            JSON.stringify({
              choices: [{ message: { refusal: "No" }, finish_reason: "content_filter" }],
            }),
          ),
        ]);
        const tokens = { record: vi.fn() };
        const voice = new ClaudeVoiceAgentFactory({
          provider: provider(),
          db,
          callStore: {
            runWithIdentityEpoch: async <T>(_id: string, _epoch: string, fn: () => T): Promise<T> =>
              fn(),
          } as CallStore,
          model: "test-model",
          metrics: { tokens, toolCalls: { add: vi.fn() }, llmTurnDuration: { record: vi.fn() } },
        }).create(context(), log);
        for await (const _event of voice.respond("Help", {
          signal: new AbortController().signal,
        })) {
        }
        const runner = new ClaudeTriageRunner({
          provider: provider(),
          db,
          model: "test-model",
          log,
        });
        await expect(
          runner.run({ orgId: "org_1", propertyId: "prop_1", text: "Help", context: {} }),
        ).rejects.toMatchObject({ kind: "refusal" });
        const spans = exporter
          .getFinishedSpans()
          .filter((span) => ["llm.generate", "triage.llm"].includes(span.name));
        expect(spans).toHaveLength(2);
        for (const span of spans) {
          expect(span.attributes["gen_ai.usage.input_tokens"]).toBeUndefined();
          expect(span.attributes["gen_ai.usage.output_tokens"]).toBeUndefined();
        }
        expect(tokens.record).not.toHaveBeenCalled();
      } finally {
        trace.disable();
        await tracing.shutdown();
      }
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
                  `data: ${JSON.stringify({ choices: [{ delta: { content: "Checking now. " }, finish_reason: null }] })}\n\n`,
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
  },
);
