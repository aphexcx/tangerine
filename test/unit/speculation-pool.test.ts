import type Anthropic from "@anthropic-ai/sdk";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { ModelRequestLedger, type ModelRequestRecord } from "../../src/agent/physical-call.js";
import type { ModelStream } from "../../src/agent/providers.js";
import {
  type ModelRequest,
  modelRequestKey,
  SpeculationPool,
  type SpeculationSummary,
  type SwitchCandidate,
} from "../../src/agent/speculation.js";

function candidate(workflowId: string, usage: Anthropic.Usage | null = null) {
  const request: ModelRequest = {
    workflowId,
    key: modelRequestKey({ system: workflowId, tools: [], messages: [] }),
    localTime: "10:00",
    saved: "nothing",
    identity: null,
  };
  let aborted = false;
  let signal: AbortSignal | undefined;
  const value: SwitchCandidate = {
    request,
    model: "test",
    open: (input) => {
      signal = input;
      const stream: ModelStream = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: workflowId },
          } satisfies Anthropic.MessageStreamEvent;
        },
        finalMessage: async () => ({
          id: "message",
          type: "message",
          role: "assistant",
          model: "test",
          content: [],
          stop_reason: "end_turn",
          stop_sequence: null,
          container: null,
          diagnostics: null,
          stop_details: null,
          usage,
        }),
        abort: () => {
          aborted = true;
        },
      };
      return stream;
    },
  };
  return { value, request, aborted: () => aborted && signal?.aborted };
}

describe("SpeculationPool", () => {
  it("keeps final-message usage when a provider sends no usage events", async () => {
    const source = candidate("repair", {
      input_tokens: 100,
      output_tokens: 10,
      cache_read_input_tokens: 40,
      cache_creation_input_tokens: 0,
      cache_creation: null,
      inference_geo: null,
      output_tokens_details: null,
      server_tool_use: null,
      service_tier: null,
      speed: null,
    });
    const summaries: SpeculationSummary[] = [];
    const pool = new SpeculationPool((summary) => summaries.push(summary));
    pool.start([source.value]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    pool.end("router_commit");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(summaries[0]).toMatchObject({
      discardedInputTokens: 100,
      discardedOutputTokens: 10,
      discardedCacheReadTokens: 40,
      discardedUnknownUsage: 0,
    });
  });
  it("buffers text until claim, keeps only the matching stream and ends once", async () => {
    const a = candidate("repair");
    const b = candidate("tours");
    const summaries: SpeculationSummary[] = [];
    const pool = new SpeculationPool((summary) => summaries.push(summary));
    pool.start([a.value, b.value]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const stream = pool.claim(a.request);
    const text: string[] = [];
    if (stream)
      for await (const event of stream)
        if (event.type === "content_block_delta" && event.delta.type === "text_delta")
          text.push(event.delta.text);
    expect(text).toEqual(["repair"]);
    expect(a.aborted()).toBe(false);
    expect(b.aborted()).toBe(true);
    pool.end("closed");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ reason: "adopted", discardedUnknownUsage: 1 });
    expect(pool.claim(a.request)).toBeNull();
  });

  it.each([
    ["other", { key: modelRequestKey({ system: "changed", tools: [], messages: [] }) }],
    ["minute_rollover", { localTime: "10:01" }],
    [
      "identity_changed",
      {
        key: modelRequestKey({ system: "verified", tools: [], messages: [] }),
        identity: { name: "Caller", unit: "101" },
      },
    ],
  ] as const)("aborts every stream on %s", async (reason, change) => {
    const a = candidate("repair");
    const b = candidate("tours");
    const summaries: SpeculationSummary[] = [];
    const pool = new SpeculationPool((summary) => summaries.push(summary));
    pool.start([a.value, b.value]);
    expect(pool.claim({ ...a.request, ...change })).toBeNull();
    expect(a.aborted()).toBe(true);
    expect(b.aborted()).toBe(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(summaries[0]?.reason).toBe(reason);
  });

  it("opens the candidates it is given and never starts after end", () => {
    const candidates = Array.from({ length: 2 }, (_, index) => candidate(String(index)));
    let starts = 0;
    const values = candidates.map(({ value }) => ({
      ...value,
      open: (signal: AbortSignal) => {
        starts += 1;
        return value.open(signal);
      },
    }));
    const pool = new SpeculationPool(() => undefined);
    pool.start(values.slice(0, 1));
    expect(starts).toBe(1);
    pool.end("closed");
    pool.start(values.slice(1));
    expect(starts).toBe(1);
    expect(candidates[0]?.aborted()).toBe(true);
  });

  it("stores a candidate whose request could not open as an unused error in the pool's race", () => {
    const rows: ModelRequestRecord[] = [];
    const clock = {
      receivedAt: performance.now(),
      log: pino({ level: "silent" }),
      ledger: new ModelRequestLedger((row) => rows.push(row)),
    };
    const pool = new SpeculationPool(() => undefined, clock, "race-open");
    const { value } = candidate("repair");
    expect(() =>
      pool.start([
        {
          ...value,
          open: () => {
            throw new Error("open failed");
          },
        },
      ]),
    ).toThrow("open failed");
    expect(rows).toEqual([
      expect.objectContaining({
        purpose: "speculative",
        raceId: "race-open",
        used: false,
        outcome: "error",
      }),
    ]);
  });
});
