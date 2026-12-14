import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import {
  ModelRequestLedger,
  type ModelRequestRecord,
  PhysicalCall,
} from "../../src/agent/physical-call.js";
import { RoutingSafetyError } from "../../src/agent/routing-safety-error.js";
import { startRoutingCheck } from "../../src/retell/routing-check.js";

const HEDGE = 50;
const BUDGET = 400;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function classifier(script: Array<{ after: number; answer?: boolean; error?: Error } | "never">) {
  const signals: AbortSignal[] = [];
  const classify = vi.fn(
    (_statements: readonly string[], signal: AbortSignal) =>
      new Promise<boolean>((resolve, reject) => {
        const step = script[signals.length];
        signals.push(signal);
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        if (!step || step === "never") return;
        setTimeout(() => {
          if (step.error) reject(step.error);
          else resolve(step.answer ?? false);
        }, step.after);
      }),
  );
  return { classify, signals };
}

const start = (classify: Parameters<typeof startRoutingCheck>[0], stop = new AbortController()) =>
  startRoutingCheck(classify, ["I would like the leasing office."], stop.signal, HEDGE, BUDGET);

describe("hedged routing emergency check", () => {
  it("starts no second request when the first answers clear in time", async () => {
    const { classify } = classifier([{ after: 10, answer: false }]);
    const check = start(classify);
    expect(await check.read()).toMatchObject({ result: "clear", requests: 1, answeredBy: 1 });
    await sleep(HEDGE * 2);
    expect(classify).toHaveBeenCalledOnce();
  });

  it("takes a fast second answer when the first request is slow, and aborts the first", async () => {
    const { classify, signals } = classifier(["never", { after: 10, answer: false }]);
    const check = start(classify);
    const result = await check.read();
    expect(result).toMatchObject({ result: "clear", requests: 2, answeredBy: 2 });
    expect(result.ms).toBeGreaterThanOrEqual(HEDGE);
    expect(result.ms).toBeLessThan(BUDGET);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  });

  it("times out at the budget from the check's start when both requests are slow", async () => {
    const { classify } = classifier(["never", "never"]);
    const result = await start(classify).read();
    expect(result).toMatchObject({ result: "timeout", reason: "timeout", requests: 2 });
    expect(result.ms).toBeGreaterThanOrEqual(BUDGET - 5);
    expect(result.ms).toBeLessThan(BUDGET + 300);
  });

  it("lets an emergency answered after a clear one win when it comes before the gate reads", async () => {
    const { classify } = classifier([
      { after: HEDGE + 200, answer: true },
      { after: 10, answer: false },
    ]);
    const check = start(classify);
    expect(await check.settled).toMatchObject({ result: "clear", answeredBy: 2 });
    await sleep(250);
    expect(await check.read()).toMatchObject({ result: "emergency", answeredBy: 1, requests: 2 });
  });

  it("decides emergency at once when the first answer says emergency", async () => {
    const { classify, signals } = classifier(["never", { after: 10, answer: true }]);
    const check = start(classify);
    expect(await check.settled).toMatchObject({ result: "emergency", answeredBy: 2 });
    expect(signals[0]?.aborted).toBe(true);
    expect(await check.read()).toMatchObject({ result: "emergency", answeredBy: 2 });
  });

  it("keeps the clear answer when the gate reads before a later emergency, and aborts the rest", async () => {
    const { classify, signals } = classifier([
      { after: HEDGE + 200, answer: true },
      { after: 10, answer: false },
    ]);
    const check = start(classify);
    expect(await check.read()).toMatchObject({ result: "clear", answeredBy: 2 });
    expect(signals[0]?.aborted).toBe(true);
    await sleep(250);
    expect(await check.read()).toMatchObject({ result: "clear", answeredBy: 2 });
  });

  it("does not end the check on one request's error while the other still runs", async () => {
    const { classify } = classifier([
      { after: HEDGE + 20, error: new RoutingSafetyError("not_json") },
      { after: 60, answer: false },
    ]);
    expect(await start(classify).read()).toMatchObject({
      result: "clear",
      answeredBy: 2,
      requests: 2,
    });
  });

  it("ends with the error when no other request is running", async () => {
    const { classify } = classifier([{ after: 10, error: new RoutingSafetyError("not_json") }]);
    const result = await start(classify).read();
    expect(result).toMatchObject({ result: "error", reason: "not_json", requests: 1 });
    await sleep(HEDGE * 2);
    expect(classify).toHaveBeenCalledOnce();
  });

  it("ends with the second request's error when both requests fail", async () => {
    const { classify } = classifier([
      { after: HEDGE + 20, error: new RoutingSafetyError("not_json") },
      { after: 60, error: new RoutingSafetyError("refusal") },
    ]);
    expect(await start(classify).read()).toMatchObject({
      result: "error",
      reason: "refusal",
      requests: 2,
    });
  });

  it("treats an answer that is not a boolean as an error", async () => {
    const classify = vi.fn(async () => "yes" as unknown as boolean);
    expect(await start(classify).read()).toMatchObject({ result: "error", reason: "wrong_shape" });
  });

  it("fails without a classifier", async () => {
    expect(await start(undefined).read()).toMatchObject({
      result: "error",
      reason: "provider_error",
    });
  });

  it("ignores an answer that arrives after the budget", async () => {
    const { classify } = classifier([{ after: BUDGET + 50, answer: false }, "never"]);
    const check = start(classify);
    expect(await check.read()).toMatchObject({ result: "timeout" });
    await sleep(100);
    expect(await check.read()).toMatchObject({ result: "timeout" });
  });

  it("aborts both requests when the check is stopped", async () => {
    const { classify, signals } = classifier(["never", "never"]);
    const stop = new AbortController();
    const check = start(classify, stop);
    await sleep(HEDGE + 20);
    stop.abort();
    expect(await check.read()).toMatchObject({ result: "aborted", requests: 2 });
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  });

  it("stores both hedged requests as one race and marks the answer that decided the check", async () => {
    const rows: ModelRequestRecord[] = [];
    const clock = {
      receivedAt: performance.now(),
      log: pino({ level: "silent" }),
      responseId: 4,
      ledger: new ModelRequestLedger((row) => rows.push(row)),
    };
    const { classify: answer } = classifier(["never", { after: 10, answer: false }]);
    const classify: Parameters<typeof startRoutingCheck>[0] = async (statements, signal, hooks) => {
      const call = new PhysicalCall({
        model: "test-model",
        workflowId: null,
        purpose: "emergency_check",
        clock: hooks.clock,
      });
      hooks.onPhysical?.(call);
      try {
        const found = await answer(statements, signal);
        call.finish("req-check", undefined, "ok");
        return found;
      } catch (error) {
        call.finish(null, undefined, "aborted");
        throw error;
      }
    };
    const check = startRoutingCheck(
      classify,
      ["I would like the leasing office."],
      new AbortController().signal,
      HEDGE,
      BUDGET,
      clock,
    );
    expect(await check.read()).toMatchObject({ result: "clear", requests: 2, answeredBy: 2 });
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    const [race] = new Set(rows.map((row) => row.raceId));
    expect(race).toEqual(expect.any(String));
    expect(rows.every((row) => row.raceId === race)).toBe(true);
    expect(rows.map((row) => [row.purpose, row.responseId, row.used, row.outcome]).sort()).toEqual(
      [
        ["emergency_check", 4, false, "discarded"],
        ["emergency_check", 4, true, "ok"],
      ].sort(),
    );
  });

  it("stores a check that needed no hedge as one request outside any race", async () => {
    const rows: ModelRequestRecord[] = [];
    const clock = {
      receivedAt: performance.now(),
      log: pino({ level: "silent" }),
      ledger: new ModelRequestLedger((row) => rows.push(row)),
    };
    const { classify: answer } = classifier([{ after: 10, answer: false }]);
    const classify: Parameters<typeof startRoutingCheck>[0] = async (statements, signal, hooks) => {
      const call = new PhysicalCall({
        model: "test-model",
        workflowId: null,
        purpose: "emergency_check",
        clock: hooks.clock,
      });
      hooks.onPhysical?.(call);
      const found = await answer(statements, signal);
      call.finish("req-check", undefined, "ok");
      return found;
    };
    const check = startRoutingCheck(
      classify,
      ["I would like the leasing office."],
      new AbortController().signal,
      HEDGE,
      BUDGET,
      clock,
    );
    expect(await check.read()).toMatchObject({ result: "clear", requests: 1 });
    await sleep(HEDGE * 2);
    expect(rows).toEqual([
      expect.objectContaining({
        purpose: "emergency_check",
        raceId: null,
        used: true,
        outcome: "ok",
      }),
    ]);
  });

  it("marks the late emergency answer as the one used when it overrides a clear answer", async () => {
    const rows: ModelRequestRecord[] = [];
    const clock = {
      receivedAt: performance.now(),
      log: pino({ level: "silent" }),
      ledger: new ModelRequestLedger((row) => rows.push(row)),
    };
    const { classify: answer } = classifier([
      { after: HEDGE + 200, answer: true },
      { after: 10, answer: false },
    ]);
    const classify: Parameters<typeof startRoutingCheck>[0] = async (statements, signal, hooks) => {
      const call = new PhysicalCall({
        model: "test-model",
        workflowId: null,
        purpose: "emergency_check",
        clock: hooks.clock,
      });
      hooks.onPhysical?.(call);
      try {
        const found = await answer(statements, signal);
        call.finish(found ? "req-emergency" : "req-clear", undefined, "ok");
        return found;
      } catch (error) {
        call.finish(null, undefined, "aborted");
        throw error;
      }
    };
    const check = startRoutingCheck(
      classify,
      ["I would like the leasing office."],
      new AbortController().signal,
      HEDGE,
      BUDGET,
      clock,
    );
    expect(await check.settled).toMatchObject({ result: "clear", answeredBy: 2 });
    await sleep(250);
    expect(await check.read()).toMatchObject({ result: "emergency", answeredBy: 1 });
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    expect(rows.map((row) => [row.providerRequestId, row.used, row.outcome]).sort()).toEqual(
      [
        ["req-clear", false, "discarded"],
        ["req-emergency", true, "ok"],
      ].sort(),
    );
  });

  it("marks a hedged check that timed out as using neither request", async () => {
    const rows: ModelRequestRecord[] = [];
    const clock = {
      receivedAt: performance.now(),
      log: pino({ level: "silent" }),
      ledger: new ModelRequestLedger((row) => rows.push(row)),
    };
    const { classify: answer } = classifier(["never", "never"]);
    const classify: Parameters<typeof startRoutingCheck>[0] = async (statements, signal, hooks) => {
      const call = new PhysicalCall({
        model: "test-model",
        workflowId: null,
        purpose: "emergency_check",
        clock: hooks.clock,
      });
      hooks.onPhysical?.(call);
      try {
        return await answer(statements, signal);
      } catch (error) {
        call.finish(null, undefined, "aborted");
        throw error;
      }
    };
    const check = startRoutingCheck(
      classify,
      ["I would like the leasing office."],
      new AbortController().signal,
      HEDGE,
      BUDGET,
      clock,
    );
    expect(await check.read()).toMatchObject({ result: "timeout", requests: 2 });
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    expect(rows.map((row) => [row.used, row.outcome])).toEqual([
      [false, "discarded"],
      [false, "discarded"],
    ]);
  });
});

describe("routing emergency check edges", () => {
  it("reports a stopped check without a classifier as aborted", async () => {
    const stop = new AbortController();
    stop.abort();
    expect(await start(undefined, stop).settled).toMatchObject({ result: "aborted" });
  });

  it("puts a request reported after the second one started into the race", async () => {
    const rows: ModelRequestRecord[] = [];
    const clock = {
      receivedAt: performance.now(),
      log: pino({ level: "silent" }),
      ledger: new ModelRequestLedger((row) => rows.push(row)),
    };
    const { classify: answer } = classifier(["never", { after: 10, answer: false }]);
    let asked = 0;
    const classify: Parameters<typeof startRoutingCheck>[0] = async (statements, signal, hooks) => {
      const late = asked++ === 0;
      if (late) await sleep(HEDGE + 20);
      const call = new PhysicalCall({
        model: "test-model",
        workflowId: null,
        purpose: "emergency_check",
        clock: hooks.clock,
      });
      hooks.onPhysical?.(call);
      try {
        const found = await answer(statements, signal);
        call.finish("req-check", undefined, "ok");
        return found;
      } catch (error) {
        call.finish(null, undefined, "aborted");
        throw error;
      }
    };
    const check = startRoutingCheck(
      classify,
      ["I would like the leasing office."],
      new AbortController().signal,
      HEDGE,
      BUDGET,
      clock,
    );
    expect(await check.read()).toMatchObject({ result: "clear", requests: 2 });
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    expect(new Set(rows.map((row) => row.raceId)).size).toBe(1);
    expect(rows[0]?.raceId).toEqual(expect.any(String));
  });
});

describe("routing emergency check answers settling in the same tick", () => {
  function sameTick() {
    const rows: ModelRequestRecord[] = [];
    const clock = {
      receivedAt: performance.now(),
      log: pino({ level: "silent" }),
      ledger: new ModelRequestLedger((row) => rows.push(row)),
    };
    const answers: Array<(found: boolean) => void> = [];
    const classify: Parameters<typeof startRoutingCheck>[0] = async (
      _statements,
      signal,
      hooks,
    ) => {
      const call = new PhysicalCall({
        model: "test-model",
        workflowId: null,
        purpose: "emergency_check",
        clock: hooks.clock,
      });
      hooks.onPhysical?.(call);
      try {
        const found = await new Promise<boolean>((resolve, reject) => {
          answers.push(resolve);
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        call.finish("req-check", undefined, "ok");
        return found;
      } catch (error) {
        call.finish(null, undefined, "aborted");
        throw error;
      }
    };
    const check = startRoutingCheck(
      classify,
      ["I would like the leasing office."],
      new AbortController().signal,
      HEDGE,
      BUDGET,
      clock,
    );
    return { rows, answers, check };
  }
  const used = (rows: ModelRequestRecord[]) =>
    rows
      .map((row) => [row.startMs, row.used])
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map((pair) => pair[1]);

  it("reports emergency when the first answers clear and the second emergency in one tick", async () => {
    const { rows, answers, check } = sameTick();
    await sleep(HEDGE + 20);
    expect(answers).toHaveLength(2);
    answers[0]?.(false);
    answers[1]?.(true);
    expect(await check.read()).toMatchObject({ result: "emergency", answeredBy: 2, requests: 2 });
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    expect(used(rows)).toEqual([false, true]);
  });

  it("reports emergency when the first answers emergency and the second clear in one tick", async () => {
    const { rows, answers, check } = sameTick();
    await sleep(HEDGE + 20);
    answers[0]?.(true);
    answers[1]?.(false);
    expect(await check.read()).toMatchObject({ result: "emergency", answeredBy: 1, requests: 2 });
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    expect(used(rows)).toEqual([true, false]);
  });

  it("reports clear from the first when both answer clear in one tick", async () => {
    const { rows, answers, check } = sameTick();
    await sleep(HEDGE + 20);
    answers[0]?.(false);
    answers[1]?.(false);
    expect(await check.read()).toMatchObject({ result: "clear", answeredBy: 1, requests: 2 });
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    expect(used(rows)).toEqual([true, false]);
  });

  it.each([0, 1, 2, 3, 4])(
    "stores the request read() answers with as used when a clear and an emergency settle %i microtasks apart",
    async (gap) => {
      const { rows, answers, check } = sameTick();
      await sleep(HEDGE + 20);
      answers[0]?.(false);
      for (let index = 0; index < gap; index++) await Promise.resolve();
      answers[1]?.(true);
      const result = await check.read();
      await vi.waitFor(() => expect(rows).toHaveLength(2));
      expect(used(rows)).toEqual(result.answeredBy === 2 ? [false, true] : [true, false]);
      expect(result.result).toBe(result.answeredBy === 2 ? "emergency" : "clear");
    },
  );
});

describe("routing emergency check budget", () => {
  it("counts the budget from the check's start, so a late second request cannot extend it", async () => {
    const { classify } = classifier(["never", "never"]);
    const stop = new AbortController();
    const check = startRoutingCheck(
      classify,
      ["I would like the leasing office."],
      stop.signal,
      350,
      BUDGET,
    );
    const result = await check.read();
    expect(result).toMatchObject({ result: "timeout", requests: 2 });
    expect(result.ms).toBeLessThan(BUDGET + 250);
  });
});
