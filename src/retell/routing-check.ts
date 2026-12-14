import { randomUUID } from "node:crypto";
import { type HedgeAttempt, startHedge } from "../agent/hedge.js";
import type { PhysicalCall, PhysicalClock } from "../agent/physical-call.js";
import { RoutingSafetyError } from "../agent/routing-safety-error.js";
import type { ClassifyHooks } from "../agent/types.js";

/**
 * When the first classifier request has not answered this long after the check started, an
 * identical second request starts. Measured on 2026-11-16 through the provider code on
 * claude-sonnet-5-5: 160 classifier calls, alone or beside a streaming model call, took p50 about
 * 750 ms, p90 about 1.15 s and at most 1.8 s. One live check got no answer in 3 s.
 */
export const ROUTING_CHECK_HEDGE_MS = 1500;
export const ROUTING_CHECK_BUDGET_MS = 3000;

export type RoutingCheckOutcome = {
  result: "clear" | "emergency" | "timeout" | "error" | "aborted";
  reason?: string;
  startedAt: number;
  ms: number;
  attempts: number;
  requests: 1 | 2;
  answeredBy?: 1 | 2;
  firstByteMs?: number;
};

export type RoutingCheck = {
  settled: Promise<RoutingCheckOutcome>;
  read(): Promise<RoutingCheckOutcome>;
};

type Classify = (
  callerStatements: readonly string[],
  signal: AbortSignal,
  hooks: ClassifyHooks,
) => Promise<boolean>;

export function startRoutingCheck(
  classify: Classify | undefined,
  callerStatements: readonly string[],
  stop: AbortSignal,
  hedgeMs = ROUTING_CHECK_HEDGE_MS,
  budgetMs = ROUTING_CHECK_BUDGET_MS,
  clock?: PhysicalClock,
): RoutingCheck {
  const race = randomUUID();
  const physicals = new Map<HedgeAttempt, PhysicalCall>();
  const startedAt = performance.now();
  const timeout = AbortSignal.timeout(budgetMs);
  const signal = AbortSignal.any([timeout, stop]);
  let attempts = 0;
  let firstByteAt: number | undefined;
  let running = 0;
  let decided: RoutingCheckOutcome | undefined;
  let lateEmergency: RoutingCheckOutcome | undefined;
  let closed = false;
  let disposed = false;
  const outcome = (
    result: RoutingCheckOutcome["result"],
    extra: { reason?: string; answeredBy?: HedgeAttempt } = {},
  ): RoutingCheckOutcome => ({
    result,
    ...extra,
    startedAt,
    ms: Math.round(performance.now() - startedAt),
    attempts,
    requests: hedge?.requests() ?? 1,
    ...(firstByteAt === undefined ? {} : { firstByteMs: Math.round(firstByteAt - startedAt) }),
  });
  const dispose = () => {
    if (disposed || !decided) return;
    disposed = true;
    const final = lateEmergency ?? decided;
    for (const [n, call] of physicals) call.disposition(final.answeredBy === n, final.result);
  };
  const close = () => {
    closed = true;
    hedge?.abort();
    dispose();
  };
  let hedged = false;
  const hedge = classify
    ? startHedge<boolean>({
        hedgeMs,
        signal,
        async run(n, attemptSignal) {
          if (n === 2) {
            hedged = true;
            physicals.get(1)?.joinRace(race);
          }
          running += 1;
          const found = await classify(callerStatements, attemptSignal, {
            onRequest: () => {
              attempts += 1;
            },
            onResponse: () => {
              firstByteAt ??= performance.now();
            },
            ...(clock ? { clock } : {}),
            onPhysical: (call) => {
              physicals.set(n, call);
              if (hedged) call.joinRace(race);
            },
          });
          if (typeof found !== "boolean") throw new RoutingSafetyError("wrong_shape");
          return found;
        },
        onSettled(n, result) {
          running -= 1;
          if (result.status === "fulfilled" && result.value) {
            if (!closed) lateEmergency ??= outcome("emergency", { answeredBy: n });
            close();
          }
          if (decided && running === 0) dispose();
        },
      })
    : undefined;
  const settled: Promise<RoutingCheckOutcome> = hedge
    ? hedge.first.then(
        ({ value, by }) => {
          decided = outcome(value ? "emergency" : "clear", { answeredBy: by });
          if (value) close();
          else if (running === 0) dispose();
          return decided;
        },
        (error: unknown) => {
          decided = signal.aborted
            ? timeout.aborted
              ? outcome("timeout", { reason: "timeout" })
              : outcome("aborted")
            : outcome("error", {
                reason: error instanceof RoutingSafetyError ? error.category : "provider_error",
              });
          close();
          return decided;
        },
      )
    : Promise.resolve(
        signal.aborted ? outcome("aborted") : outcome("error", { reason: "provider_error" }),
      );
  return {
    settled,
    async read() {
      const first = await settled;
      close();
      return lateEmergency ?? first;
    },
  };
}
