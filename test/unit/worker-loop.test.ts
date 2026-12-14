import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runLoop, type TickResult } from "../../src/workers/loop.js";

const lines: Array<Record<string, unknown>> = [];
const log = pino(
  { level: "trace" },
  { write: (line: string) => void lines.push(JSON.parse(line)) },
);

beforeEach(() => {
  lines.length = 0;
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

const messages = () => lines.map((l) => [l.loop, l.msg]);

function scripted(results: TickResult[]) {
  const calls: number[] = [];
  const tick = vi.fn(async () => {
    calls.push(Date.now());
    const next = results.shift();
    if (next === undefined) throw new Error("tick called past script");
    return next;
  });
  return { tick, calls };
}

describe("runLoop", () => {
  it("logs and sleeps pollMs after a thrown tick instead of dying", async () => {
    const controller = new AbortController();
    let n = 0;
    const tick = vi.fn(async (): Promise<TickResult> => {
      n++;
      if (n === 1) throw new Error("boom");
      return "idle";
    });
    const done = runLoop({ name: "t", log, pollMs: 1000, signal: controller.signal, tick });

    await vi.advanceTimersByTimeAsync(0);
    expect(tick).toHaveBeenCalledTimes(1);
    expect(messages()).toEqual([
      ["t", "loop started"],
      ["t", "loop tick failed"],
    ]);
    expect(lines[1]?.err).toMatchObject({ message: "boom" });
    await vi.advanceTimersByTimeAsync(999);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(tick).toHaveBeenCalledTimes(2);

    controller.abort();
    await done;
    expect(messages().at(-1)).toEqual(["t", "loop stopped"]);
  });

  it("runs again immediately after worked and sleeps pollMs after idle", async () => {
    const controller = new AbortController();
    const { tick, calls } = scripted(["worked", "worked", "idle", "idle"]);
    const done = runLoop({ name: "t", log, pollMs: 500, signal: controller.signal, tick });

    await vi.advanceTimersByTimeAsync(0);
    expect(tick).toHaveBeenCalledTimes(3);
    expect(new Set(calls).size).toBe(1);

    await vi.advanceTimersByTimeAsync(500);
    expect(tick).toHaveBeenCalledTimes(4);
    expect(calls[3]).toBe((calls[0] ?? 0) + 500);

    controller.abort();
    await done;
  });

  it("stops without running another tick when aborted during an idle sleep", async () => {
    const controller = new AbortController();
    const { tick } = scripted(["idle"]);
    const done = runLoop({ name: "t", log, pollMs: 60_000, signal: controller.signal, tick });

    await vi.advanceTimersByTimeAsync(0);
    expect(tick).toHaveBeenCalledTimes(1);
    controller.abort();
    await expect(done).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it("stops after the current tick when aborted mid-tick, even if it returned worked", async () => {
    const controller = new AbortController();
    const tick = vi.fn(async (): Promise<TickResult> => {
      controller.abort();
      return "worked";
    });
    await runLoop({ name: "t", log, pollMs: 10, signal: controller.signal, tick });
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it("does not tick at all when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { tick } = scripted([]);
    await runLoop({ name: "t", log, pollMs: 10, signal: controller.signal, tick });
    expect(tick).not.toHaveBeenCalled();
  });
});
