import { and, desc, eq, notInArray } from "drizzle-orm";
import { TRIAGE_LEASE_RENEW_MS } from "../calls/store.js";
import type { Call, Triage, TriageStatus, Urgency, WorkOrder } from "../db/schema.js";
import { triages, workOrderNotes, workOrders } from "../db/schema.js";
import type { Deps } from "../deps.js";
import { InvalidSessionSnapshotError, validateSessionSnapshot } from "../lines/config.js";
import type { Logger } from "../logger.js";
import { workOrderToJson } from "../storage/serialize.js";
import { roundConfidenceToHundredths } from "../storage/triages.js";
import { recordFailure as recordSpanFailure, startSpan } from "../telemetry/trace.js";
import { recordUsage } from "../telemetry/usage.js";
import { enqueueWebhookEvent } from "../webhooks/enqueue.js";
import { TriageError } from "./runner.js";
import { hasCallerSpeech, transcriptFromTurns } from "./transcript.js";
import { logTriageTransition } from "./transition-log.js";
import type { Event } from "./triage-lifecycle.js";
import type { TriageResult } from "./types.js";

export type TriageWorkerDeps = Pick<Deps, "db" | "callStore" | "triage" | "log" | "metrics">;
export type TriageOutcome = "completed" | "skipped" | "failed";

export const DEFAULT_MAX_ATTEMPTS = 5;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 3_600_000;
const MAX_ERROR_CHARS = 2000;

export function triageBackoffMs(attempts: number): number {
  const n = Math.max(1, Math.floor(attempts));
  return Math.min(BASE_BACKOFF_MS * 2 ** (n - 1), MAX_BACKOFF_MS);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

class LeaseLost extends Error {
  constructor() {
    super("triage: lease lost, the call was re-claimed by another worker");
  }
}

const errorText = (err: unknown): string =>
  (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR_CHARS);

function recordTriageOutcome(outcome: "failed" | "skipped"): void {
  recordUsage("tangerine.triage.completed", { outcome });
}

function logTransition(
  log: Logger,
  id: string,
  from: TriageStatus,
  event: Event,
  to: TriageStatus,
): void {
  logTriageTransition(log, id, from, event, to, "triage-worker");
}

const URGENCY_RANK: Record<Urgency, number> = {
  emergency: 3,
  urgent: 2,
  routine: 1,
  informational: 0,
};

const serializeTriage = (t: Triage) => ({
  id: t.id,
  callId: t.callId,
  propertyId: t.propertyId,
  category: t.category,
  urgency: t.urgency,
  responsibility: t.responsibility,
  summary: t.summary,
  recommendedAction: t.recommendedAction,
  requiresVendor: t.requiresVendor,
  vendorTrade: t.vendorTrade,
  citations: t.citations,
  confidence: Number(t.confidence),
  model: t.model,
  createdAt: t.createdAt.toISOString(),
});

async function persistTriage(
  deps: TriageWorkerDeps,
  call: Call,
  result: TriageResult,
): Promise<{ triage: Triage; workOrder: WorkOrder | null; workOrderCreated: boolean }> {
  return deps.db.transaction(async (tx) => {
    const [own] = await tx
      .select()
      .from(workOrders)
      .where(eq(workOrders.callId, call.id))
      .orderBy(desc(workOrders.createdAt))
      .limit(1);
    const [note] = own
      ? []
      : await tx
          .select({ workOrderId: workOrderNotes.workOrderId })
          .from(workOrderNotes)
          .where(and(eq(workOrderNotes.callId, call.id), eq(workOrderNotes.orgId, call.orgId)))
          .orderBy(desc(workOrderNotes.createdAt))
          .limit(1);
    const [noted] = note
      ? await tx
          .select()
          .from(workOrders)
          .where(
            and(
              eq(workOrders.id, note.workOrderId),
              eq(workOrders.orgId, call.orgId),
              notInArray(workOrders.status, ["resolved", "canceled"]),
            ),
          )
          .limit(1)
      : [];
    const existing = own ?? noted;
    const urgency =
      note && URGENCY_RANK[result.urgency] < URGENCY_RANK.urgent ? "informational" : result.urgency;

    const [triage] = await tx
      .insert(triages)
      .values({
        orgId: call.orgId,
        callId: call.id,
        propertyId: call.propertyId,
        category: result.category,
        urgency,
        responsibility: result.responsibility,
        summary: result.summary,
        recommendedAction: result.recommendedAction,
        requiresVendor: result.requiresVendor,
        vendorTrade: result.vendorTrade,
        citations: result.citations,
        confidence: roundConfidenceToHundredths(result.confidence),
        model: result.model,
        raw: result.raw,
      })
      .returning();
    if (!triage) throw new Error("triage insert returned no row");

    let workOrder: WorkOrder | null = null;
    let workOrderCreated = false;
    let mayCreate = !existing && urgency !== "informational";
    if (mayCreate && call.sessionConfigSnapshot !== null && call.handoffReason !== "emergency") {
      try {
        const snapshot = validateSessionSnapshot(call.sessionConfigSnapshot, call.propertyId);
        mayCreate =
          snapshot.kind === "legacy" ||
          snapshot.revision.workflows.some(
            (workflow) =>
              workflow.kind === "builtin" &&
              workflow.builtinId === "report_repair" &&
              workflow.enabled,
          );
      } catch (error) {
        if (!(error instanceof InvalidSessionSnapshotError)) throw error;
      }
    }
    if (existing) {
      const priority =
        URGENCY_RANK[urgency] > URGENCY_RANK[existing.priority] ? urgency : existing.priority;
      const [row] = await tx
        .update(workOrders)
        .set({
          triageId: own ? triage.id : (existing.triageId ?? triage.id),
          priority,
          description: `${existing.description}\n\nTriage: ${result.summary}\nRecommended: ${result.recommendedAction}`,
        })
        .where(eq(workOrders.id, existing.id))
        .returning();
      if (!row) throw new Error("work order update returned no row");
      workOrder = row;
    } else if (mayCreate) {
      const [row] = await tx
        .insert(workOrders)
        .values({
          orgId: call.orgId,
          propertyId: call.propertyId,
          unitId: call.unitId,
          residentId: call.residentId,
          callId: call.id,
          triageId: triage.id,
          priority: urgency,
          category: result.category,
          title: result.workOrderTitle,
          description: `${result.summary}\n\nRecommended: ${result.recommendedAction}`,
        })
        .returning();
      if (!row) throw new Error("work order insert returned no row");
      workOrder = row;
      workOrderCreated = true;
    }

    const held = await deps.callStore.finishTriage(
      call,
      { status: "completed", summary: result.summary },
      tx,
    );
    if (!held) throw new LeaseLost();

    const callPayload = {
      id: call.id,
      twilioCallSid: call.twilioCallSid,
      provider: call.provider,
      providerCallId: call.providerCallId,
      channel: call.channel,
      propertyId: call.propertyId,
      residentId: call.residentId,
      unitId: call.unitId,
    };
    const workOrderPayload = workOrder ? workOrderToJson(workOrder) : null;
    if (call.channel === "voice") {
      await enqueueWebhookEvent(tx, call.orgId, "call.triaged", {
        call: callPayload,
        triage: serializeTriage(triage),
        workOrder: workOrderPayload,
      });
    } else {
      await enqueueWebhookEvent(tx, call.orgId, "conversation.triaged", {
        conversation: { ...callPayload, channel: call.channel },
        triage: serializeTriage(triage),
        workOrder: workOrderPayload,
      });
    }
    if (workOrderPayload && workOrderCreated) {
      await enqueueWebhookEvent(
        tx,
        call.orgId,
        "work_order.created",
        { workOrder: workOrderPayload },
        { origin: "triage", channel: call.channel },
      );
    }
    return { triage, workOrder, workOrderCreated };
  });
}

async function recordFailure(
  deps: TriageWorkerDeps,
  call: Call,
  err: unknown,
  maxAttempts: number,
  log: Logger,
): Promise<void> {
  const attempts = call.triageAttempts;
  const retryable = err instanceof TriageError ? err.retryable : true;
  const limit =
    err instanceof TriageError && err.retryLimit !== null
      ? Math.min(err.retryLimit, maxAttempts)
      : maxAttempts;
  const kind = err instanceof TriageError ? err.kind : "unexpected";
  const error = errorText(err);

  if (err instanceof LeaseLost) {
    log.warn({ attempt: attempts }, "triage: lease lost, outcome discarded");
    return;
  }
  if (!retryable || attempts >= limit) {
    const held = await deps.callStore.finishTriage(call, {
      status: "failed",
      error,
      retryAfterMs: null,
    });
    if (!held) {
      log.warn({ err, kind, attempt: attempts }, "triage: lease lost, failure discarded");
      return;
    }
    logTransition(log, call.id, "running", "fail", "failed");
    log.error(
      { err, kind, attempt: attempts, limit, retryable, from: "running", to: "failed" },
      "triage: giving up",
    );
    deps.metrics.triages.add(1, { outcome: "failed", urgency: "none" });
    recordTriageOutcome("failed");
    return;
  }
  const retryAfterMs = Math.max(
    triageBackoffMs(attempts),
    err instanceof TriageError && err.retryAt !== null ? err.retryAt - Date.now() : 0,
  );
  const held = await deps.callStore.finishTriage(call, { status: "failed", error, retryAfterMs });
  if (!held) {
    log.warn({ err, kind, attempt: attempts }, "triage: lease lost, failure discarded");
    return;
  }
  logTransition(log, call.id, "running", "fail", "failed");
  log.warn(
    { err, kind, attempt: attempts, limit, retryAfterMs, from: "running", to: "failed" },
    "triage: attempt failed, will retry",
  );
  deps.metrics.triages.add(1, { outcome: "retry", urgency: "none" });
}

export async function processTriageForCall(
  deps: TriageWorkerDeps,
  callId: string,
  opts: { maxAttempts?: number } = {},
): Promise<TriageOutcome> {
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const log = deps.log.child({ module: "triage-worker", callId });

  const ctx = await deps.callStore.loadContext(callId, { allowInvalidSnapshot: true });
  if (!ctx) {
    log.error({ from: "running", to: "failed" }, "triage: call not found");
    deps.metrics.triages.add(1, { outcome: "failed", urgency: "none" });
    recordTriageOutcome("failed");
    return "failed";
  }
  const { call, property, resident, unit } = ctx;

  if (call.triageAttempts > maxAttempts) {
    const held = await deps.callStore.finishTriage(call, {
      status: "failed",
      error: call.triageError ?? "triage attempts exhausted",
      retryAfterMs: null,
    });
    if (held) logTransition(log, call.id, "running", "fail", "failed");
    log.warn(
      { attempt: call.triageAttempts, maxAttempts, from: "running", to: "failed" },
      "triage: re-claimed an exhausted call, not retrying",
    );
    return "failed";
  }

  const turns = await deps.callStore.listTurns(callId);

  if (!hasCallerSpeech(turns)) {
    const held = await deps.callStore.finishTriage(call, {
      status: "skipped",
      summary: "No caller speech",
    });
    if (held) logTransition(log, call.id, "running", "skip", "skipped");
    log.info({ turns: turns.length, from: "running", to: "skipped" }, "triage: skipped");
    deps.metrics.triages.add(1, { outcome: "skipped", urgency: "none" });
    recordTriageOutcome("skipped");
    return "skipped";
  }

  const span = startSpan("triage.run", {
    ...(deps.triage.model ? { model: deps.triage.model } : {}),
  });
  const renewal = setInterval(() => {
    deps.callStore.renewTriageLease(call).then(
      (held) => {
        if (!held) log.warn({ attempt: call.triageAttempts }, "triage: lease lost during the run");
      },
      (err) => log.warn({ err, attempt: call.triageAttempts }, "triage: lease renewal failed"),
    );
  }, TRIAGE_LEASE_RENEW_MS);
  try {
    const result = await deps.triage.run({
      orgId: call.orgId,
      propertyId: call.propertyId,
      text: transcriptFromTurns(turns, call.channel),
      context: {
        propertyName: property.name,
        propertyNotes: property.notes,
        residentName: resident?.name ?? null,
        unitLabel: unit?.label ?? null,
        receivedAt: call.startedAt,
        timezone: property.timezone,
      },
    });
    const { triage, workOrder, workOrderCreated } = await persistTriage(deps, call, result);
    logTransition(log, call.id, "running", "complete", "completed");
    log.info(
      {
        triageId: triage.id,
        workOrderId: workOrder?.id ?? null,
        workOrderCreated,
        urgency: triage.urgency,
        category: result.category,
        responsibility: result.responsibility,
        from: "running",
        to: "completed",
      },
      "triage: completed",
    );
    deps.metrics.triages.add(1, { outcome: "completed", urgency: triage.urgency });
    span.setAttributes({ outcome: "completed" });
    return "completed";
  } catch (err) {
    recordSpanFailure(span, err);
    span.setAttributes({ outcome: "failed" });
    await recordFailure(deps, call, err, maxAttempts, log);
    return "failed";
  } finally {
    clearInterval(renewal);
    span.end();
  }
}

export async function startTriageWorker(
  deps: TriageWorkerDeps,
  opts: { pollMs: number; signal: AbortSignal; maxAttempts?: number },
): Promise<void> {
  const log = deps.log.child({ module: "triage-worker" });
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  log.info({ pollMs: opts.pollMs, maxAttempts }, "triage worker started");

  while (!opts.signal.aborted) {
    let claimed: Call | null = null;
    let claimFrom: TriageStatus | undefined;
    try {
      claimed = await deps.db.transaction((tx) =>
        deps.callStore.claimForTriage(tx, (from) => {
          claimFrom = from;
        }),
      );
    } catch (err) {
      log.error({ err }, "triage: claim failed");
    }
    if (!claimed) {
      await sleep(opts.pollMs, opts.signal);
      continue;
    }
    if (claimFrom)
      logTransition(
        log,
        claimed.id,
        claimFrom,
        claimFrom === "running" ? "reclaim" : "claim",
        "running",
      );
    log.info(
      { callId: claimed.id, attempt: claimed.triageAttempts, to: "running" },
      "triage: claimed",
    );
    let outcome: TriageOutcome = "failed";
    try {
      outcome = await processTriageForCall(deps, claimed.id, { maxAttempts });
    } catch (err) {
      log.error({ err, callId: claimed.id }, "triage: unhandled failure");
      try {
        await recordFailure(deps, claimed, err, maxAttempts, log.child({ callId: claimed.id }));
      } catch (recordErr) {
        log.error(
          { err: recordErr, callId: claimed.id },
          "triage: failure not recorded, the call waits for its lease to end",
        );
      }
    }
    if (outcome === "failed") await sleep(opts.pollMs, opts.signal);
  }
  log.info("triage worker stopped");
}
