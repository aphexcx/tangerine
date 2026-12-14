import Anthropic from "@anthropic-ai/sdk";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OPENROUTER_OPENING_ROUTER_MODEL } from "../../src/agent/opening-router.js";
import { createModelProvider, type ModelProvider } from "../../src/agent/providers.js";
import type { CallContext } from "../../src/agent/types.js";
import { type ClaudeVoiceAgentDeps, ClaudeVoiceAgentFactory } from "../../src/agent/voice-agent.js";
import type { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import type { Db } from "../../src/db/client.js";
import { searchDocuments } from "../../src/documents/search.js";
import { resolveLineRevision } from "../../src/lines/config.js";
import { ClaudeTriageRunner, TriageError } from "../../src/triage/runner.js";

vi.mock("../../src/documents/search.js", () => ({ searchDocuments: vi.fn() }));

const KEY = "sk-or-v1-test-openrouter-key";
const VOICE = "anthropic/claude-sonnet-5.5";
const MESSAGES_URL = "https://openrouter.ai/api/v1/messages";
const db = {} as Db;
const now = new Date("2026-11-02T15:04:00Z");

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

type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "tool_use"; id: string; name: string; input: unknown };

function events(blocks: Block[], model = VOICE): object[] {
  const out: object[] = [
    {
      type: "message_start",
      message: {
        id: "msg_or_1",
        type: "message",
        role: "assistant",
        model,
        provider: "Anthropic",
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
      out.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      out.push({
        type: "content_block_delta",
        index,
        delta: { type: "text_delta", text: block.text },
      });
    } else if (block.type === "thinking") {
      out.push({
        type: "content_block_start",
        index,
        content_block: { type: "thinking", thinking: "", signature: "" },
      });
      out.push({
        type: "content_block_delta",
        index,
        delta: { type: "thinking_delta", thinking: block.thinking },
      });
      out.push({
        type: "content_block_delta",
        index,
        delta: { type: "signature_delta", signature: block.signature },
      });
    } else {
      out.push({
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
      });
      const json = JSON.stringify(block.input);
      const split = Math.floor(json.length / 2);
      for (const partial_json of [json.slice(0, split), json.slice(split)])
        out.push({
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json },
        });
    }
    out.push({ type: "content_block_stop", index });
  }
  out.push({
    type: "message_delta",
    delta: {
      stop_reason: blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
      stop_sequence: null,
    },
    usage: {
      input_tokens: 13,
      output_tokens: 5,
      cache_read_input_tokens: 7,
      cache_creation_input_tokens: 2,
      output_tokens_details: { thinking_tokens: 3 },
      cost: 0.0001,
    },
  });
  out.push({ type: "message_stop" });
  return out;
}

function frames(list: object[]): string {
  return list
    .map(
      (event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`,
    )
    .join("");
}

function sse(blocks: Block[], generation = "gen-1", model = VOICE): Response {
  return new Response(`: OPENROUTER PROCESSING\n\n${frames(events(blocks, model))}`, {
    headers: { "content-type": "text/event-stream", "x-generation-id": generation },
  });
}

function json(status: number, body: object, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-generation-id": "gen-err", ...headers },
  });
}

type Sent = {
  url: string;
  headers: Headers;
  body: Record<string, unknown> & { messages: unknown[] };
};

function fakeHttp(responses: Array<Response | (() => Response)>) {
  const requests: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init: RequestInit) => {
      requests.push({
        url: String(input instanceof Request ? input.url : input),
        headers: new Headers(init.headers),
        body: JSON.parse(String(init.body)),
      });
      const next = responses.shift();
      if (!next) throw new Error("Unexpected model request");
      return typeof next === "function" ? next() : next;
    }),
  );
  return requests;
}

const provider = () =>
  createModelProvider({ TANGERINE_LLM_PROVIDER: "openrouter", OPENROUTER_API_KEY: KEY });

function agent(lines: string[] = [], deps: { provider?: ModelProvider; model?: string } = {}) {
  return new ClaudeVoiceAgentFactory({
    provider: deps.provider ?? provider(),
    db,
    callStore: {
      runWithIdentityEpoch: async <T>(_id: string, _epoch: string, fn: () => T): Promise<T> => fn(),
    } as CallStore,
    model: deps.model ?? VOICE,
  }).create(context(), pino({}, { write: (line: string) => lines.push(line) }));
}

async function respond(lines: string[] = [], deps: { provider?: ModelProvider } = {}) {
  const out = [];
  for await (const event of agent(lines, deps).respond("Help", {
    signal: new AbortController().signal,
    toolEvents: true,
  }))
    out.push(event);
  return out;
}

const modelCalls = (lines: string[]) =>
  lines.map((line) => JSON.parse(line)).filter((record) => record.msg === "model call");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("OpenRouter with an Anthropic model", () => {
  it("sends the voice agent's cache marker and fills the cached-token usage fields", async () => {
    const requests = fakeHttp([sse([{ type: "text", text: "Hello." }])]);
    const lines: string[] = [];
    await respond(lines);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(MESSAGES_URL);
    const system = requests[0]?.body.system as Anthropic.TextBlockParam[];
    expect(system[0]).toMatchObject({ type: "text", cache_control: { type: "ephemeral" } });
    expect(system.slice(1).every((block) => block.cache_control === undefined)).toBe(true);
    expect(modelCalls(lines)).toEqual([
      expect.objectContaining({
        inputTokens: 13,
        outputTokens: 5,
        thinkingTokens: 3,
        cacheReadTokens: 7,
        cacheWriteTokens: 2,
      }),
    ]);
  });

  it("sends low effort and Anthropic's default thinking, and between_tools to the emergency check", async () => {
    const requests = fakeHttp([
      sse([{ type: "text", text: "Hello." }]),
      json(200, {
        id: "msg_check",
        type: "message",
        role: "assistant",
        model: VOICE,
        content: [{ type: "text", text: '{"emergency":false}' }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 9, output_tokens: 4 },
      }),
    ]);
    await respond();
    const factory = new ClaudeVoiceAgentFactory({
      provider: provider(),
      db,
      model: VOICE,
    } as ClaudeVoiceAgentDeps);
    await expect(
      factory.classifyRoutingEmergency(["my sink drips"], new AbortController().signal),
    ).resolves.toBe(false);
    expect(requests[0]?.body).toMatchObject({
      model: VOICE,
      stream: true,
      output_config: { effort: "low" },
      thinking: { type: "adaptive", display: "omitted" },
    });
    expect(requests[1]?.body).toMatchObject({
      model: VOICE,
      thinking: { type: "between_tools" },
    });
    expect(requests[1]?.body).not.toHaveProperty("output_config");
  });

  it("keeps strict tool schemas by naming the structured outputs beta", async () => {
    const requests = fakeHttp([sse([{ type: "text", text: "Hi." }])]);
    await provider()
      .stream({
        model: VOICE,
        max_tokens: 10,
        messages: [{ role: "user", content: "Help" }],
        tools: [
          {
            name: "submit",
            strict: true,
            input_schema: { type: "object", properties: {}, additionalProperties: false },
          },
        ],
      })
      .finalMessage();
    expect(requests[0]?.headers.get("x-anthropic-beta")).toBe("structured-outputs-2025-11-13");
    expect(requests[0]?.body.tools).toMatchObject([{ name: "submit", strict: true }]);
  });

  it("yields the same stream events and final message as Anthropic direct", async () => {
    const blocks: Block[] = [
      { type: "thinking", thinking: "", signature: "sig-1" },
      { type: "text", text: "Checking." },
      { type: "tool_use", id: "call_a", name: "dial_vendor", input: { who: "plumber" } },
    ];
    const read = async (adapter: ModelProvider, model: string) => {
      const stream = adapter.stream({
        model,
        max_tokens: 100,
        messages: [{ role: "user", content: "Help" }],
      });
      const seen: unknown[] = [];
      for await (const event of stream) seen.push(event);
      const { id: _id, model: _model, ...message } = await stream.finalMessage();
      return { seen, message, requestId: stream.request_id };
    };
    fakeHttp([sse(blocks, "gen-1", VOICE)]);
    const viaOpenRouter = await read(provider(), VOICE);
    vi.stubEnv("ANTHROPIC_BASE_URL", "");
    fakeHttp([
      new Response(frames(events(blocks, "claude-sonnet-5-5")), {
        headers: { "content-type": "text/event-stream", "request-id": "req_1" },
      }),
    ]);
    const direct = await read(
      createModelProvider({ TANGERINE_LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "test" }),
      "claude-sonnet-5-5",
    );
    const types = (seen: unknown[]) =>
      seen.map((event) => {
        const { message: _message, ...rest } = event as { message?: unknown };
        return rest;
      });
    expect(types(viaOpenRouter.seen)).toEqual(types(direct.seen));
    expect(viaOpenRouter.message).toEqual(direct.message);
    expect(viaOpenRouter.requestId).toBe("gen-1");
  });

  it("speaks the first text before the rest of the reply has arrived", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const all = events([{ type: "text", text: "One moment. I am checking that now." }]);
    const first = all.slice(0, 3);
    const rest = all.slice(3);
    fakeHttp([
      () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode(frames(first)));
              await held;
              controller.enqueue(new TextEncoder().encode(frames(rest)));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream", "x-generation-id": "gen-1" } },
        ),
    ]);
    const iterator = agent()
      .respond("Help", { signal: new AbortController().signal })
      [Symbol.asyncIterator]();
    const firstEvent = await iterator.next();
    expect(firstEvent.value).toMatchObject({ type: "text" });
    release();
    while (!(await iterator.next()).done) {}
  });

  it("announces a tool and an emergency while the tool call is still streaming", async () => {
    fakeHttp([
      sse([
        {
          type: "tool_use",
          id: "call_e",
          name: "escalate_emergency",
          input: { emergency_type: "property", summary: "ceiling leak" },
        },
      ]),
      sse([{ type: "text", text: "Help is coming." }]),
    ]);
    const seen = await respond();
    expect(seen.slice(0, 2)).toMatchObject([
      { type: "tool_start", names: ["escalate_emergency"] },
      { type: "emergency_classified", emergencyType: "property" },
    ]);
  });

  it("round-trips tool calls, tool results and the thinking blocks before them", async () => {
    const requests = fakeHttp([
      sse([
        { type: "thinking", thinking: "", signature: "sig-abc" },
        { type: "tool_use", id: "call_a", name: "dial_vendor", input: { who: "plumber" } },
        { type: "tool_use", id: "call_b", name: "end_call", input: { reason: "later" } },
      ]),
      sse([{ type: "text", text: "I will check that for you." }]),
    ]);
    const seen = await respond();
    expect(seen.at(-1)).toMatchObject({ type: "text", delta: "I will check that for you." });
    expect(requests.map((request) => request.url)).toEqual([MESSAGES_URL, MESSAGES_URL]);
    expect(requests[1]?.body.messages.slice(-2)).toEqual([
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "", signature: "sig-abc" },
          expect.objectContaining({ type: "tool_use", id: "call_a", input: { who: "plumber" } }),
          expect.objectContaining({ type: "tool_use", id: "call_b", input: { reason: "later" } }),
        ],
      },
      {
        role: "user",
        content: [
          expect.objectContaining({ type: "tool_result", tool_use_id: "call_a", is_error: true }),
          expect.objectContaining({ type: "tool_result", tool_use_id: "call_b", is_error: true }),
        ],
      },
    ]);
  });

  it("runs triage over the Messages endpoint with its cache marker and high effort", async () => {
    vi.mocked(searchDocuments).mockResolvedValue([]);
    const requests = fakeHttp([
      sse(
        [{ type: "tool_use", id: "s", name: "search_documents", input: { query: "heater" } }],
        "gen-1",
        "anthropic/claude-opus-5.5",
      ),
      sse([{ type: "text", text: "done" }], "gen-2", "anthropic/claude-opus-5.5"),
      sse([{ type: "text", text: "done" }], "gen-3", "anthropic/claude-opus-5.5"),
    ]);
    const runner = new ClaudeTriageRunner({
      provider: provider(),
      db,
      model: "anthropic/claude-opus-5.5",
      log: pino({ level: "silent" }),
    });
    await runner
      .run({ orgId: "org_1", propertyId: "prop_1", text: "No hot water", context: {} })
      .catch(() => {});
    expect(requests[0]?.url).toBe(MESSAGES_URL);
    expect(requests[0]?.body).toMatchObject({
      stream: true,
      output_config: { effort: "high" },
      system: [expect.objectContaining({ cache_control: { type: "ephemeral" } })],
    });
    expect(requests[1]?.body.messages.slice(-2)).toMatchObject([
      { role: "assistant", content: [{ type: "tool_use", id: "s" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "s" }] },
    ]);
  });

  it("pins every request to Anthropic's own serving with no fallback provider or model", async () => {
    const requests = fakeHttp([sse([{ type: "text", text: "Hello." }])]);
    await respond();
    expect(requests[0]?.body.provider).toEqual({ only: ["anthropic"], allow_fallbacks: false });
    expect(requests[0]?.body).not.toHaveProperty("models");
    expect(requests[0]?.body).not.toHaveProperty("fallbacks");
  });

  it.each([
    { status: 404, attempts: 1, retryable: false, type: "not_found_error" },
    { status: 503, attempts: 3, retryable: true, type: "api_error" },
    { status: 429, attempts: 3, retryable: true, type: "rate_limit_error" },
  ])(
    "treats a $status refusal to serve as the same error as on Anthropic, after $attempts attempts",
    async ({ status, attempts, retryable, type }) => {
      const requests = fakeHttp(
        Array.from({ length: attempts }, () =>
          json(
            status,
            {
              type: "error",
              error: { type, message: "No allowed providers are available", error_type: type },
              request_id: "gen-err",
            },
            { "retry-after-ms": "1" },
          ),
        ),
      );
      const adapter = provider();
      const failure = await adapter
        .stream({ model: VOICE, max_tokens: 10, messages: [{ role: "user", content: "Help" }] })
        .finalMessage()
        .catch((error: unknown) => error);
      expect(failure).toMatchObject({ status, requestID: "gen-err" });
      expect(adapter.classifyError(failure)).toEqual({ retryable, aborted: false });
      expect(requests).toHaveLength(attempts);

      fakeHttp([json(status, { type: "error", error: { type, message: "x" } })]);
      vi.mocked(searchDocuments).mockResolvedValue([]);
      const triage = await new ClaudeTriageRunner({
        provider: createModelProvider({
          TANGERINE_LLM_PROVIDER: "openrouter",
          OPENROUTER_API_KEY: KEY,
        }),
        db,
        model: "anthropic/claude-opus-5.5",
        log: pino({ level: "silent" }),
      })
        .run({ orgId: "org_1", propertyId: "prop_1", text: "x", context: {} })
        .catch((error: unknown) => error);
      if (attempts === 1) expect(triage).toMatchObject({ retryable: false });
      expect(triage).toBeInstanceOf(TriageError);
    },
  );

  it("treats an error event in the middle of the stream as a retryable failure", async () => {
    fakeHttp([
      new Response(
        `${frames(events([{ type: "text", text: "Hel" }]).slice(0, 3))}event: error\ndata: ${JSON.stringify(
          {
            type: "error",
            error: { type: "overloaded_error", message: "busy", error_type: "provider_overloaded" },
          },
        )}\n\n`,
        { headers: { "content-type": "text/event-stream", "x-generation-id": "gen-1" } },
      ),
    ]);
    const adapter = provider();
    const failure = await adapter
      .stream({ model: VOICE, max_tokens: 10, messages: [{ role: "user", content: "Help" }] })
      .finalMessage()
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Anthropic.APIError);
    expect(failure).toMatchObject({ type: "overloaded_error" });
    expect(adapter.classifyError(failure)).toEqual({ retryable: true, aborted: false });
  });

  it("retries an in-flight budget 402 as OpenRouter's chat path does", async () => {
    fakeHttp([
      json(
        402,
        {
          type: "error",
          error: {
            type: "billing_error",
            message: "budget",
            metadata: { limit_source: "openrouter_in_flight_budget" },
          },
        },
        { "retry-after": "1" },
      ),
      json(402, { type: "error", error: { type: "billing_error", message: "no credits" } }),
    ]);
    const adapter = provider();
    const call = () =>
      adapter
        .create({ model: VOICE, max_tokens: 10, messages: [{ role: "user", content: "Help" }] })
        .catch((error: unknown) => error);
    expect(adapter.classifyError(await call())).toEqual({ retryable: true, aborted: false });
    expect(adapter.classifyError(await call())).toEqual({ retryable: false, aborted: false });
  });

  it("retries a busy upstream, reports each attempt and the request id like Anthropic direct", async () => {
    fakeHttp([
      json(
        529,
        { type: "error", error: { type: "overloaded_error", message: "busy" } },
        {
          "retry-after-ms": "1",
        },
      ),
      sse([{ type: "text", text: "Hello." }], "gen-42"),
    ]);
    const lines: string[] = [];
    await respond(lines);
    expect(modelCalls(lines)).toEqual([
      expect.objectContaining({ retries: 1, modelRequestId: "gen-42", modelMessageId: "msg_or_1" }),
    ]);
  });

  it("stops an in-flight stream on the caller's abort without another request", async () => {
    let aborted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const signal = init.signal as AbortSignal;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  frames(events([{ type: "text", text: "Checking now. " }]).slice(0, 4)),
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
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }),
    );
    const ac = new AbortController();
    const seen = [];
    for await (const event of agent().respond("Help", { signal: ac.signal })) {
      seen.push(event);
      ac.abort();
    }
    expect(seen).toMatchObject([{ type: "text" }]);
    expect(aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("times out a request whose response never starts, as a retryable failure", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let calls = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (_url: string, init: RequestInit) =>
            new Promise((_resolve, reject) => {
              calls++;
              (init.signal as AbortSignal).addEventListener("abort", () =>
                reject(new DOMException("Aborted", "AbortError")),
              );
            }),
        ),
      );
      const adapter = provider();
      const pending = adapter
        .create({ model: VOICE, max_tokens: 10, messages: [{ role: "user", content: "Help" }] })
        .catch((error: unknown) => error);
      for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(60_000 + 10_000);
      const failure = await pending;
      expect(failure).toBeInstanceOf(Anthropic.APIConnectionTimeoutError);
      expect(adapter.classifyError(failure)).toEqual({ retryable: true, aborted: false });
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends the OpenRouter key only to openrouter.ai and never logs it", async () => {
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://elsewhere.example");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-not-for-openrouter");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "anthropic-token-not-for-openrouter");
    const requests = fakeHttp([
      sse([{ type: "text", text: "Hello." }]),
      json(401, { type: "error", error: { type: "authentication_error", message: "bad key" } }),
    ]);
    const lines: string[] = [];
    await respond(lines);
    const failing = agent(lines);
    await (async () => {
      for await (const _event of failing.respond("Help", {
        signal: new AbortController().signal,
      })) {
      }
    })().catch(() => {});
    expect(requests.map((request) => new URL(request.url).origin)).toEqual([
      "https://openrouter.ai",
      "https://openrouter.ai",
    ]);
    for (const request of requests) {
      expect(request.headers.get("authorization")).toBe(`Bearer ${KEY}`);
      expect(request.headers.get("x-api-key")).toBeNull();
    }
    expect(lines.some((line) => line.includes("model turn failed"))).toBe(true);
    expect(lines.join("\n")).not.toContain(KEY);
  });

  it("asks the opening router on OpenRouter's id for the same Haiku model", async () => {
    const requests = fakeHttp([
      new Response(
        JSON.stringify({
          id: "msg_router",
          type: "message",
          role: "assistant",
          model: OPENROUTER_OPENING_ROUTER_MODEL,
          content: [
            { type: "tool_use", id: "tu", name: "route", input: { workflow: "report_repair" } },
          ],
          stop_reason: "tool_use",
          stop_sequence: null,
          usage: { input_tokens: 321, output_tokens: 7 },
        }),
        { headers: { "content-type": "application/json", "x-generation-id": "gen-r" } },
      ),
    ]);
    const factory = new ClaudeVoiceAgentFactory({
      provider: provider(),
      db,
      model: VOICE,
    } as ClaudeVoiceAgentDeps);
    const route = await factory.routeOpening({
      revision: resolveLineRevision(undefined, "prop_1"),
      assistantLastSaid: "Thanks for calling. How can I help?",
      callerSaid: "my sink is leaking",
      signal: new AbortController().signal,
      clock: { receivedAt: performance.now(), log: pino({ level: "silent" }) },
    });
    expect(route).toEqual({ kind: "workflow", workflowId: "report_repair" });
    expect(requests[0]?.url).toBe(MESSAGES_URL);
    expect(requests[0]?.body).toMatchObject({
      model: "anthropic/claude-haiku-5.5",
      tool_choice: { type: "tool", name: "route" },
      provider: { only: ["anthropic"], allow_fallbacks: false },
    });
    expect(requests[0]?.body).not.toHaveProperty("thinking");
  });

  it("keeps other OpenRouter models on chat completions", async () => {
    const requests = fakeHttp([
      new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "Done." } }] }),
      ),
    ]);
    const factory = new ClaudeVoiceAgentFactory({
      provider: provider(),
      db,
      model: "openai/gpt-5.1",
    } as ClaudeVoiceAgentDeps);
    expect(
      await factory.routeOpening({
        revision: resolveLineRevision(undefined, "prop_1"),
        assistantLastSaid: null,
        callerSaid: "hi",
        signal: new AbortController().signal,
        clock: { receivedAt: performance.now(), log: pino({ level: "silent" }) },
      }),
    ).toEqual({ kind: "error", reason: "provider_error" });
    await provider()
      .create({
        model: "openai/gpt-5.1",
        max_tokens: 5,
        messages: [{ role: "user", content: "x" }],
      })
      .catch(() => {});
    expect(requests.map((request) => request.url)).toEqual([
      "https://openrouter.ai/api/v1/chat/completions",
    ]);
  });
});
