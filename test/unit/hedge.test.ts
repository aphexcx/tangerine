import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { startHedge } from "../../src/agent/hedge.js";

describe("startHedge", () => {
  it("starts no second request after the first fails before the threshold", async () => {
    const started: number[] = [];
    const hedge = startHedge<string>({
      hedgeMs: 20,
      signal: new AbortController().signal,
      run: async (attempt) => {
        started.push(attempt);
        throw new Error("refused");
      },
    });
    await expect(hedge.first).rejects.toThrow("refused");
    await sleep(60);
    expect(started).toEqual([1]);
    expect(hedge.requests()).toBe(1);
  });

  it("starts no second request after the first throws while starting", async () => {
    const started: number[] = [];
    const hedge = startHedge<string>({
      hedgeMs: 20,
      signal: new AbortController().signal,
      run: (attempt) => {
        started.push(attempt);
        throw new Error("no client");
      },
    });
    await expect(hedge.first).rejects.toThrow("no client");
    await sleep(60);
    expect(started).toEqual([1]);
  });

  it("starts no second request after the caller stops before the threshold", async () => {
    const started: number[] = [];
    const caller = new AbortController();
    const hedge = startHedge<string>({
      hedgeMs: 20,
      signal: caller.signal,
      run: (attempt, signal) => {
        started.push(attempt);
        return new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        );
      },
    });
    caller.abort(new Error("hung up"));
    await expect(hedge.first).rejects.toThrow("hung up");
    await sleep(60);
    expect(started).toEqual([1]);
  });

  it("starts a second request at the threshold and aborts the slower one", async () => {
    const aborted: number[] = [];
    const hedge = startHedge<number>({
      hedgeMs: 20,
      signal: new AbortController().signal,
      run: (attempt, signal) =>
        new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted.push(attempt);
            reject(signal.reason);
          });
          if (attempt === 2) setTimeout(() => resolve(attempt), 5);
        }),
    });
    expect(await hedge.first).toEqual({ value: 2, by: 2 });
    hedge.abortLosers();
    await sleep(10);
    expect(hedge.requests()).toBe(2);
    expect(aborted).toEqual([1]);
  });
});
