import { setTimeout as sleep } from "node:timers/promises";
import type Anthropic from "@anthropic-ai/sdk";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { hedgeFirstEvent } from "../../src/agent/hedged-stream.js";
import {
  ModelRequestLedger,
  type ModelRequestRecord,
  PhysicalCall,
} from "../../src/agent/physical-call.js";
import type { ModelStream } from "../../src/agent/providers.js";

function silentStream(signal: AbortSignal, failAfterMs?: number): ModelStream {
  const ended = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    if (failAfterMs !== undefined) setTimeout(() => reject(new Error("overloaded")), failAfterMs);
  });
  ended.catch(() => undefined);
  return {
    [Symbol.asyncIterator]: () => ({ next: () => ended }),
    finalMessage: () => ended,
    abort: () => undefined,
    request_id: null,
  };
}

function harness(failAfterMs?: (attempt: number) => number | undefined, race?: string) {
  const rows: ModelRequestRecord[] = [];
  const ledger = new ModelRequestLedger((row) => rows.push(row));
  const clock = { receivedAt: performance.now(), log: pino({ level: "silent" }), ledger };
  const caller = new AbortController();
  const stream = hedgeFirstEvent({
    signal: caller.signal,
    hedgeMs: 20,
    ...(race ? { race } : {}),
    open: (attempt, signal, race) => ({
      physical: new PhysicalCall({
        model: "m",
        workflowId: null,
        purpose: "answer",
        clock,
        ...(race ? { race } : {}),
      }),
      stream: silentStream(signal, failAfterMs?.(attempt)),
    }),
  });
  const consume = async () => {
    try {
      for await (const _ of stream) return;
    } catch {
      stream.abort();
      stream.physical?.answered({
        iteration: 0,
        firstTextAt: null,
        outcome: caller.signal.aborted ? "aborted" : "error",
        stopReason: null,
        retries: null,
        spokenChars: 0,
      });
    }
  };
  return { rows, ledger, caller, stream, consume };
}

describe("hedged answering stream", () => {
  it("stores an interrupted request as the aborted answer as soon as the caller stops", async () => {
    const { rows, caller, consume } = harness();
    const consumed = consume();
    caller.abort(new Error("caller spoke"));
    await consumed;
    await sleep(5);
    expect(rows).toEqual([
      expect.objectContaining({ raceId: null, used: true, outcome: "aborted" }),
    ]);
  });

  it("stores both requests of an interrupted hedge at once, the first as the aborted answer", async () => {
    const { rows, caller, stream, consume } = harness();
    const consumed = consume();
    await sleep(40);
    expect(stream.requests()).toBe(2);
    caller.abort(new Error("caller spoke"));
    await consumed;
    await sleep(5);
    expect(rows).toHaveLength(2);
    const [first, second] = [...rows].sort((a, b) => a.startMs - b.startMs);
    expect(first).toMatchObject({ used: true, outcome: "aborted" });
    expect(second).toMatchObject({ used: false, outcome: "discarded", raceId: first?.raceId });
    expect(first?.raceId).toEqual(expect.any(String));
  });

  it("names the request still running as the answer when the caller stops after the first failed", async () => {
    const { rows, caller, stream, consume } = harness((attempt) =>
      attempt === 1 ? 30 : undefined,
    );
    const consumed = consume();
    await sleep(45);
    caller.abort(new Error("caller spoke"));
    await consumed;
    await sleep(5);
    expect(stream.attempt()).toBe(2);
    const [first, second] = [...rows].sort((a, b) => a.startMs - b.startMs);
    expect(first).toMatchObject({ used: false, outcome: "error" });
    expect(second).toMatchObject({ used: true, outcome: "aborted", raceId: first?.raceId });
  });

  it("keeps the speculation race id it was given for both requests", async () => {
    const { rows, caller, consume } = harness(undefined, "pool-race");
    const consumed = consume();
    await sleep(40);
    caller.abort(new Error("caller spoke"));
    await consumed;
    await sleep(5);
    expect(rows.map((row) => [row.raceId, row.used, row.outcome]).sort()).toEqual(
      [
        ["pool-race", false, "discarded"],
        ["pool-race", true, "aborted"],
      ].sort(),
    );
  });

  it("names the request that failed last as the answer when both fail", async () => {
    const { rows, stream, consume } = harness((attempt) => (attempt === 1 ? 30 : 50));
    await consume();
    await sleep(5);
    expect(stream.attempt()).toBe(2);
    expect(stream.physicalId).toBe(stream.physical?.id);
    const [first, second] = [...rows].sort((a, b) => a.startMs - b.startMs);
    expect(first).toMatchObject({ used: false, outcome: "error" });
    expect(second).toMatchObject({ used: true, outcome: "error", raceId: first?.raceId });
  });

  it("discards the second request when both first events arrive in one tick", async () => {
    const rows: ModelRequestRecord[] = [];
    const ledger = new ModelRequestLedger((row) => rows.push(row));
    const clock = { receivedAt: performance.now(), log: pino({ level: "silent" }), ledger };
    const firsts: Array<() => void> = [];
    const stream = hedgeFirstEvent({
      signal: new AbortController().signal,
      hedgeMs: 20,
      open: (_attempt, signal) => {
        const aborted = new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
        aborted.catch(() => undefined);
        const first = new Promise<IteratorResult<Anthropic.MessageStreamEvent>>((resolve) =>
          firsts.push(() =>
            resolve({
              done: false,
              value: {
                type: "message_start",
                message: { usage: { input_tokens: 7, output_tokens: 0 } },
              } as Anthropic.MessageStreamEvent,
            }),
          ),
        );
        return {
          physical: new PhysicalCall({ model: "m", workflowId: null, purpose: "answer", clock }),
          stream: {
            [Symbol.asyncIterator]: () => ({ next: () => first }),
            finalMessage: () => aborted,
            abort: () => undefined,
            request_id: null,
          },
        };
      },
    });
    await sleep(40);
    expect(firsts).toHaveLength(2);
    firsts[0]?.();
    firsts[1]?.();
    await sleep(5);
    expect(stream.answeredBy()).toBe(1);
    expect(rows).toEqual([expect.objectContaining({ used: false, outcome: "discarded" })]);
  });
});
