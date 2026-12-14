import Anthropic from "@anthropic-ai/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { anthropicProvider, createModelProvider } from "../../src/agent/providers.js";

const params: Anthropic.MessageCreateParamsNonStreaming = {
  model: "example",
  max_tokens: 123,
  messages: [{ role: "user", content: "Help" }],
  tools: [{ name: "submit", input_schema: { type: "object", properties: {} } }],
};

function sse(...chunks: object[]): Response {
  return new Response(
    `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
    { status: 200 },
  );
}

afterEach(() => vi.unstubAllGlobals());

it("reports each Anthropic SDK attempt and response to the hooks of its own call", async () => {
  const message = () =>
    new Response(
      JSON.stringify({
        id: "msg",
        type: "message",
        role: "assistant",
        model: "example",
        content: [{ type: "text", text: "Done." }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { headers: { "content-type": "application/json" } },
    );
  let hookedAttempts = 0;
  const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
    if (JSON.parse(String(init?.body)).max_tokens !== 1) return message();
    hookedAttempts += 1;
    if (hookedAttempts === 1) throw new TypeError("fetch failed");
    if (hookedAttempts === 2)
      return new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error" } }), {
        status: 529,
        headers: { "retry-after-ms": "0" },
      });
    return message();
  });
  vi.stubGlobal("fetch", fetch);
  const provider = createModelProvider({
    TANGERINE_LLM_PROVIDER: "anthropic",
    ANTHROPIC_API_KEY: "test",
  });
  const events: string[] = [];
  await Promise.all([
    provider.create(
      { ...params, max_tokens: 1 },
      {
        onRequest: () => events.push("request"),
        onResponse: () => events.push("response"),
      },
    ),
    provider.create(params),
  ]);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(events).toEqual(["request", "request", "response", "request", "response"]);
});

it.each(["anthropic", "openai", "openrouter"] as const)("requires a key for %s", (name) => {
  expect(() => createModelProvider({ TANGERINE_LLM_PROVIDER: name })).toThrow("Missing API key");
});

describe.each(["openai", "openrouter"] as const)("%s adapter", (name) => {
  const provider = () =>
    createModelProvider({
      TANGERINE_LLM_PROVIDER: name,
      OPENAI_API_KEY: "test",
      OPENROUTER_API_KEY: "test",
    });

  it("separates system blocks with a blank line and reports each HTTP attempt and response", async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(new Response("busy", { status: 503 }))
      .mockResolvedValue(
        new Response(
          JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "Done." } }] }),
        ),
      );
    vi.stubGlobal("fetch", fetch);
    let attempts = 0;
    let responses = 0;
    await provider().create(
      {
        ...params,
        system: [
          { type: "text", text: "Catalog." },
          { type: "text", text: "Local time." },
        ],
      },
      {
        onRequest: () => {
          attempts += 1;
        },
        onResponse: () => {
          responses += 1;
        },
      },
    );
    expect(JSON.parse(fetch.mock.calls[2]?.[1].body).messages[0]).toEqual({
      role: "system",
      content: "Catalog.\n\nLocal time.",
    });
    expect(attempts).toBe(3);
    expect(responses).toBe(2);
  });

  it("streams text and reconstructs fragmented tool calls and usage", async () => {
    const fetch = vi.fn().mockResolvedValue(
      sse(
        { id: "id", model: "example", choices: [{ delta: { content: "Hello " } }] },
        {
          choices: [
            {
              delta: {
                content: "there",
                tool_calls: [
                  { index: 0, id: "call", function: { name: "submit", arguments: '{"a":' } },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: { tool_calls: [{ index: 0, function: { arguments: "1}" } }] },
              finish_reason: "tool_calls",
            },
          ],
        },
        {
          choices: [],
          usage: {
            prompt_tokens: 12,
            completion_tokens: 4,
            prompt_tokens_details: { cached_tokens: 5 },
          },
        },
      ),
    );
    vi.stubGlobal("fetch", fetch);
    const stream = provider().stream(params);
    const events = [];
    for await (const event of stream) events.push(event);
    const message = await stream.finalMessage();
    expect(events).toHaveLength(2);
    expect(message.content).toEqual([
      { type: "text", text: "Hello there", citations: null },
      { type: "tool_use", id: "call", name: "submit", input: { a: 1 }, caller: { type: "direct" } },
    ]);
    expect(message.stop_reason).toBe("tool_use");
    expect(message.usage?.input_tokens).toBe(12);
    const [url, init] = fetch.mock.calls[0] ?? [];
    if (!init) throw new Error("Missing request");
    expect(url).toContain(name === "openai" ? "api.openai.com" : "openrouter.ai");
    const body = JSON.parse(init.body);
    expect(body.max_completion_tokens).toBe(123);
    expect(body.tools[0].function.name).toBe("submit");
    expect(init.headers["HTTP-Referer"]).toBe(
      name === "openrouter" ? "https://github.com/madebywelch/tangerine" : undefined,
    );
    expect(init.headers["X-Title"]).toBe(name === "openrouter" ? "Tangerine" : undefined);
  });

  it("creates a non-streaming completion with tool calls, usage, and provider headers", async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "completion",
          model: "example",
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                content: "Checking",
                tool_calls: [
                  {
                    id: "call",
                    type: "function",
                    function: { name: "submit", arguments: '{"a":1}' },
                  },
                ],
              },
            },
          ],
          usage: {
            prompt_tokens: 12,
            completion_tokens: 4,
            prompt_tokens_details: { cached_tokens: 5 },
          },
        }),
      ),
    );
    vi.stubGlobal("fetch", fetch);
    const message = await provider().create(params);
    expect(message).toMatchObject({
      id: "completion",
      stop_reason: "tool_use",
      usage: { input_tokens: 12, output_tokens: 4, cache_read_input_tokens: 5 },
      content: [
        { type: "text", text: "Checking" },
        { type: "tool_use", id: "call", name: "submit", input: { a: 1 } },
      ],
    });
    const init = fetch.mock.calls[0]?.[1];
    if (!init) throw new Error("Missing request");
    expect(JSON.parse(init.body)).toMatchObject({ stream: false });
    expect(JSON.parse(init.body).stream_options).toBeUndefined();
    expect(init.headers["HTTP-Referer"]).toBe(
      name === "openrouter" ? "https://github.com/madebywelch/tangerine" : undefined,
    );
    expect(init.headers["X-Title"]).toBe(name === "openrouter" ? "Tangerine" : undefined);
  });

  it("retries transient responses but not permanent errors", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: {}, finish_reason: "stop" }] })),
      );
    vi.stubGlobal("fetch", fetch);
    await expect(provider().create(params)).resolves.toMatchObject({ stop_reason: "end_turn" });
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch.mockReset().mockResolvedValue(new Response("private response", { status: 401 }));
    let failure: unknown;
    try {
      await provider().create(params);
    } catch (error) {
      failure = error;
    }
    expect(provider().classifyError(failure)).toEqual({ retryable: false, aborted: false });
    expect(String(failure)).not.toContain("private response");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(provider().classifyError(new TypeError("bug"))).toBeNull();
  });

  it("does not retry before a long Retry-After", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 429, headers: { "retry-after": "30" } }));
    vi.stubGlobal("fetch", fetch);
    await expect(provider().create(params)).rejects.toMatchObject({ status: 429 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["1e100", "1e999"])("fails closed for unrepresentable Retry-After %s", async (value) => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(new Response(null, { status: 429, headers: { "retry-after": value } })),
    );
    let failure: unknown;
    try {
      await provider().create(params);
    } catch (error) {
      failure = error;
    }
    expect(provider().classifyError(failure)).toEqual({ retryable: false, aborted: false });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("only retries OpenRouter in-flight budget 402s with Retry-After", async () => {
    const body = JSON.stringify({
      error: { metadata: { limit_source: "openrouter_in_flight_budget" } },
    });
    const mocked = vi
      .fn()
      .mockResolvedValueOnce(new Response(body, { status: 402, headers: { "retry-after": "90" } }))
      .mockResolvedValueOnce(new Response(body, { status: 402 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { metadata: { limit_source: "credits" } } }), {
          status: 402,
          headers: { "retry-after": "90" },
        }),
      );
    vi.stubGlobal("fetch", mocked);
    for (const expected of [name === "openrouter", false, false]) {
      let failure: unknown;
      try {
        await provider().create(params);
      } catch (error) {
        failure = error;
      }
      expect(provider().classifyError(failure)).toEqual({ retryable: expected, aborted: false });
      if (expected) expect(failure).toMatchObject({ retryAt: expect.any(Number) });
    }
    expect(mocked).toHaveBeenCalledTimes(3);
  });

  it("does not carry a transient budget classification onto a later auth error", async () => {
    const mocked = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { metadata: { limit_source: "openrouter_in_flight_budget" } } }),
          {
            status: 402,
            headers: { "retry-after": "0" },
          },
        ),
      )
      .mockResolvedValue(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", mocked);
    if (name !== "openrouter") return;
    let failure: unknown;
    try {
      await provider().create(params);
    } catch (error) {
      failure = error;
    }
    expect(provider().classifyError(failure)).toEqual({ retryable: false, aborted: false });
    expect(mocked).toHaveBeenCalledTimes(2);
  });

  it("does not invent usage when the response omits it", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ choices: [{ message: { content: "Hi" }, finish_reason: "stop" }] }),
          ),
        ),
    );
    await expect(provider().create(params)).resolves.toMatchObject({ usage: null });
  });

  it("rejects truncated streams and settles finalMessage after early close", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(new Response('data: {"choices":[]}\n\n'))
        .mockResolvedValueOnce(
          sse(
            { choices: [{ delta: { content: "Hi" } }] },
            { choices: [{ delta: {}, finish_reason: "stop" }] },
          ),
        ),
    );
    await expect(provider().stream(params).finalMessage()).rejects.toThrow("prematurely");
    const stream = provider().stream(params);
    for await (const _event of stream) break;
    await expect(stream.finalMessage()).rejects.toMatchObject({ name: "AbortError" });
  });

  it("round-trips multiple tool calls and their results", async () => {
    const fetch = vi.fn().mockImplementation(async () =>
      sse({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: "a", function: { name: "one", arguments: "{}" } },
                { index: 1, id: "b", function: { name: "two", arguments: "{}" } },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const message = await provider().stream(params).finalMessage();
    expect(message.content).toHaveLength(2);
    await provider()
      .stream({
        ...params,
        messages: [
          ...params.messages,
          {
            role: "assistant",
            content: [
              { type: "tool_use", id: "a", name: "one", input: {} },
              { type: "tool_use", id: "b", name: "two", input: {} },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "a", content: "first" },
              { type: "tool_result", tool_use_id: "b", content: "second" },
            ],
          },
        ],
      })
      .finalMessage();
    const init = fetch.mock.calls[1]?.[1];
    if (!init) throw new Error("Missing request");
    const messages = JSON.parse(init.body).messages;
    expect(messages[1].tool_calls).toHaveLength(2);
    expect(messages.slice(2)).toEqual([
      { role: "tool", tool_call_id: "a", content: "first" },
      { role: "tool", tool_call_id: "b", content: "second" },
    ]);
  });

  it("propagates caller cancellation", async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          }),
      ),
    );
    const promise = provider().create(params, { signal: controller.signal });
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
  });

  it("parses split SSE frames and maps refusals and provider errors", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        for (const part of [
          'data: {"choices":[{"del',
          'ta":{"refusal":"No"},"finish_reason":"content_filter"}]}\r\n\r\n',
          "data: [DONE]\r\n\r\n",
        ])
          controller.enqueue(encoder.encode(part));
        controller.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(new Response(stream))
        .mockResolvedValueOnce(sse({ error: { code: 403, message: "sensitive" } })),
    );
    await expect(
      provider()
        .stream({ ...params, output_config: { effort: "high" } })
        .finalMessage(),
    ).resolves.toMatchObject({ stop_reason: "refusal" });
    let failure: unknown;
    try {
      await provider().stream(params).finalMessage();
    } catch (error) {
      failure = error;
    }
    expect(provider().classifyError(failure)).toEqual({ retryable: false, aborted: false });
    expect(String(failure)).not.toContain("sensitive");
  });

  it("only sets reasoning effort on recognized reasoning models", async () => {
    const fetch = vi
      .fn()
      .mockImplementation(async () => sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
    vi.stubGlobal("fetch", fetch);
    for (const model of ["gpt-4o", "gpt-5", "openai/gpt-5.1"]) {
      await provider()
        .stream({ ...params, model, output_config: { effort: "high" } })
        .finalMessage();
    }
    const bodies = fetch.mock.calls.map((call) => JSON.parse(call[1].body));
    expect(bodies[0].reasoning_effort).toBeUndefined();
    expect(bodies[1].reasoning_effort).toBe("high");
    expect(bodies[2].reasoning_effort).toBe("high");
  });
});

it("passes Anthropic requests through the SDK and classifies its errors", async () => {
  const fetch = vi.fn().mockResolvedValue(
    new Response(
      JSON.stringify({
        id: "msg",
        type: "message",
        role: "assistant",
        model: "example",
        content: [{ type: "text", text: "Hello", citations: null }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
  const provider = anthropicProvider(new Anthropic({ apiKey: "test", fetch, maxRetries: 0 }));
  await expect(provider.create(params)).resolves.toMatchObject({ id: "msg" });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(
    provider.classifyError(new Anthropic.APIError(429, undefined, "rate limited", undefined)),
  ).toEqual({ retryable: true, aborted: false });
  expect(
    provider.classifyError(new Anthropic.APIError(401, undefined, "unauthorized", undefined)),
  ).toEqual({ retryable: false, aborted: false });
  expect(provider.classifyError(new Error("bug"))).toBeNull();
});
