import type { TriageStatus } from "../db/schema.js";
import type { Deps } from "../deps.js";
import { countCallEnded } from "../metrics.js";
import { logTriageTransition } from "../triage/transition-log.js";
import { enqueueCallCompleted } from "../webhooks/enqueue.js";
import { runLoop } from "../workers/loop.js";

/**
 * Age past which an in_progress call is treated as ended without its status callback. Twilio hangs
 * up every call at its time limit (4 hours by default), and sends the terminal status callback
 * once; if that POST was refused (replica restarting, 5xx, network), nothing else would ever
 * close the row, so it would never be triaged and never emit `call.completed`.
 */
export const STALE_CALL_AFTER_MS = 6 * 3_600_000;

export const REAPER_POLL_MS = 60_000;

export type CallReaperDeps = Pick<Deps, "callStore" | "log" | "metrics">;

export async function reapStaleCalls(
  deps: CallReaperDeps,
  staleAfterMs: number = STALE_CALL_AFTER_MS,
): Promise<number> {
  const log = deps.log.child({ module: "call-reaper" });
  let closed = 0;
  for (const call of await deps.callStore.findStaleInProgress(staleAfterMs)) {
    if (call.provider !== "twilio" || !call.twilioCallSid) continue;
    let triageFrom: TriageStatus | undefined;
    const row = await deps.callStore.close(
      call.twilioCallSid,
      "completed",
      null,
      (tx, c) => enqueueCallCompleted(tx, c).then(() => undefined),
      (from) => {
        triageFrom = from;
      },
    );
    if (!row) continue;
    if (triageFrom) logTriageTransition(log, row.id, triageFrom, "close", "pending", "call-reaper");
    closed++;
    countCallEnded(deps.metrics, row);
    log.warn(
      {
        callId: row.id,
        callSid: row.twilioCallSid,
        startedAt: row.startedAt,
        from: "in_progress",
        to: row.status,
        reason: "status_callback_missing",
      },
      "call closed by reaper: no status callback",
    );
  }
  return closed;
}

export function startCallReaper(
  deps: CallReaperDeps,
  opts: { signal: AbortSignal; pollMs?: number; staleAfterMs?: number },
): Promise<void> {
  return runLoop({
    name: "call-reaper",
    log: deps.log,
    pollMs: opts.pollMs ?? REAPER_POLL_MS,
    signal: opts.signal,
    tick: async () => ((await reapStaleCalls(deps, opts.staleAfterMs)) > 0 ? "worked" : "idle"),
  });
}
