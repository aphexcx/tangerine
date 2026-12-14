import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { Meter, meterClient } from "../../sim/meter.js";

const START = {
  type: "message_start",
  message: {
    id: "msg_meter",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-5",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: {
      input_tokens: 1000,
      output_tokens: 1,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  },
};
const OPENING = [
  START,
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello there." } },
];
const CLOSING = [
  { type: "content_block_stop", index: 0 },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 40 },
  },
  { type: "message_stop" },
];

const frame = (event: unknown) =>
  `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`;

function fakeClient(events: unknown[], { hold = false, fail = false } = {}) {
  const bodies: unknown[] = [];
  const client = new Anthropic({
    apiKey: "test",
    maxRetries: 0,
    fetch: async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const event of events) controller.enqueue(encoder.encode(frame(event)));
          if (!hold && !fail) controller.close();
          init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
        },
        pull(controller) {
          if (fail) controller.error(new Error("connection reset"));
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { client, bodies };
}

const PARAMS = {
  model: "claude-sonnet-5-5",
  max_tokens: 200,
  messages: [{ role: "user" as const, content: "x".repeat(1000) }],
};
const tag = { role: "voice" as const, conversationId: "c", turn: () => 1 };

describe("meterClient", () => {
  it("reserves the prompt estimate at the cache-write rate plus max_tokens of output", () => {
    expect(new Meter(1).reserve(PARAMS)).toBeCloseTo(0.0055425, 9);
  });

  it("sends the same request and returns the same message as the unmetered client", async () => {
    const plain = fakeClient([...OPENING, ...CLOSING]);
    const metered = fakeClient([...OPENING, ...CLOSING]);
    const meter = new Meter(1);
    const expected = await plain.client.messages.stream(PARAMS).finalMessage();
    const actual = await meterClient(metered.client, meter, tag)
      .messages.stream(PARAMS)
      .finalMessage();
    expect(actual).toEqual(expected);
    expect(metered.bodies).toEqual(plain.bodies);
    expect(meter.records.map((r) => [r.incomplete, r.costUsd])).toEqual([[false, 0.0024]]);
  });

  it("charges an aborted stream its snapshot plus max_tokens of output", async () => {
    const { client } = fakeClient(OPENING, { hold: true });
    const meter = new Meter(1);
    const stream = meterClient(client, meter, tag).messages.stream(PARAMS);
    await new Promise<void>((resolve) => stream.on("text", () => resolve()));
    const aborted = new Promise<void>((resolve) => stream.on("abort", () => resolve()));
    stream.abort();
    await aborted;
    expect(meter.records.map((r) => [r.incomplete, r.costUsd])).toEqual([[true, 0.00401]]);
  });

  it("charges a stream that ends after the response started its snapshot plus max_tokens of output", async () => {
    const { client } = fakeClient([...OPENING, ...CLOSING.slice(0, 2)]);
    const meter = new Meter(1);
    const stream = meterClient(client, meter, tag).messages.stream(PARAMS);
    await expect(stream.finalMessage()).rejects.toThrow();
    expect(meter.records.map((r) => [r.incomplete, r.outputTokens])).toEqual([[true, 40]]);
    expect(meter.records[0]?.costUsd).toBeCloseTo(0.0044, 12);
  });

  it("charges a stream aborted before any snapshot its whole reservation", async () => {
    const { client } = fakeClient([], { hold: true });
    const meter = new Meter(1);
    const reservation = new Meter(1).reserve(PARAMS);
    const stream = meterClient(client, meter, tag).messages.stream(PARAMS);
    await new Promise<void>((resolve) => stream.on("connect", () => resolve()));
    const aborted = new Promise<void>((resolve) => stream.on("abort", () => resolve()));
    stream.abort();
    await aborted;
    expect(meter.records.map((r) => r.incomplete)).toEqual([true]);
    expect(meter.records[0]?.costUsd).toBe(reservation);
    expect(meter.spentUsd).toBe(reservation);
  });

  it("charges a stream that fails after the response started its snapshot plus max_tokens of output", async () => {
    const { client } = fakeClient(OPENING, { fail: true });
    const meter = new Meter(1);
    const stream = meterClient(client, meter, tag).messages.stream(PARAMS);
    await expect(stream.finalMessage()).rejects.toThrow("connection reset");
    expect(meter.records.map((r) => [r.incomplete, r.costUsd])).toEqual([[true, 0.00401]]);
  });
});
