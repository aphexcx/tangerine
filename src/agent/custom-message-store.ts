import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { assertFence } from "../calls/fence.js";
import { verifiedLookupAt } from "../channels/context.js";
import {
  cutDbHistory,
  cutRetellHistory,
  parseHistoryBoundary,
  retellBoundaryMatches,
} from "../channels/history-boundary.js";
import type { Db, Tx } from "../db/client.js";
import {
  calls,
  callTurns,
  callWorkflowLookupFailures,
  officeMessageIntents,
  officeMessages,
} from "../db/schema.js";
import {
  residentIdentityAvailable,
  residentIdentityStamp,
} from "../integrations/pms/recognition.js";
import { validateSessionSnapshot } from "../lines/config.js";
import { saveOfficeMessage } from "../office-messages/store.js";
import type { CustomMessageAdapter } from "./custom-message.js";
import { withoutServerAcknowledgements } from "./speech.js";
import type { CallContext } from "./types.js";

export type CustomMessageScope = {
  ctx: CallContext;
  workflowId: string;
  workflowEpoch: string;
  attestWorkflow: (tx: Tx, workflowId: string, workflowEpoch: string) => Promise<boolean>;
};

async function spokenTurns(tx: Tx, callId: string) {
  return tx
    .select({ role: callTurns.role, content: callTurns.content, seq: callTurns.seq })
    .from(callTurns)
    .where(and(eq(callTurns.callId, callId), inArray(callTurns.role, ["caller", "agent"])))
    .orderBy(asc(callTurns.seq));
}

function spokenHash(turns: Awaited<ReturnType<typeof spokenTurns>>): string {
  return createHash("sha256")
    .update(JSON.stringify(turns.map(({ role, content }) => [role, content])))
    .digest("hex");
}

export async function callerDeclinedIdentification(tx: Tx, callId: string): Promise<boolean> {
  return declinedIdentification(await spokenTurns(tx, callId));
}

export function declinedIdentification(
  turns: readonly { role: string; content: string }[],
): boolean {
  return turns.some((turn, index) => {
    if (turn.role !== "caller") return false;
    const text = turn.content.trim();
    if (
      /^(?:no[, ]+)?i (?:(?:decline|refuse|prefer not) to|(?:do not|don't) want to|(?:will not|won't)) (?:give|provide|share) (?:my )?(?:name(?: and (?:my )?unit)?|unit|identification)[.!]?$/i.test(
        text,
      )
    )
      return true;
    return (
      /^(?:no|no thanks|no thank you)[.!]?$/i.test(text) &&
      index > 0 &&
      turns[index - 1]?.role === "agent" &&
      /^(?:may i have|can (?:i have|you (?:give|provide|share))|would you (?:give|provide|share)) (?:me )?(?:your )?(?:name and (?:your )?unit|name|unit|identification)\?$/i.test(
        withoutServerAcknowledgements(turns[index - 1]?.content ?? "").trim(),
      )
    );
  });
}

async function current(tx: Tx, scope: CustomMessageScope) {
  const { ctx } = scope;
  if (
    !scope.workflowId ||
    !scope.workflowEpoch ||
    ctx.identityInvalidated ||
    !ctx.identityEpoch ||
    !ctx.property?.id ||
    !ctx.orgId ||
    !ctx.callId
  )
    throw new Error("missing context");
  if (ctx.fence) {
    if (ctx.fence.callId !== ctx.callId) throw new Error("invalid fence");
    await assertFence(tx, ctx.fence);
  }
  const [call] = await tx
    .select()
    .from(calls)
    .where(
      and(
        eq(calls.id, ctx.callId),
        eq(calls.orgId, ctx.orgId),
        eq(calls.propertyId, ctx.property.id),
      ),
    );
  if (
    call?.status !== "in_progress" ||
    call.identityEpoch !== ctx.identityEpoch ||
    !call.sessionConfigSnapshot ||
    !(await scope.attestWorkflow(tx, scope.workflowId, scope.workflowEpoch))
  )
    throw new Error("stale session");
  const snapshot = validateSessionSnapshot(call.sessionConfigSnapshot, ctx.property.id);
  if (snapshot.kind !== "configured") throw new Error("invalid snapshot");
  const failures = await tx
    .select({ attempt: callWorkflowLookupFailures.attempt })
    .from(callWorkflowLookupFailures)
    .where(eq(callWorkflowLookupFailures.callId, call.id));
  let identity: "verified" | "attempted" | "not_attempted" =
    failures.length >= 2 || (await callerDeclinedIdentification(tx, call.id))
      ? "attempted"
      : "not_attempted";
  if (ctx.callerVerified) {
    const boundAt = verifiedLookupAt(call.lookupEvidence, ctx.resident, ctx.unit);
    if (
      !ctx.resident ||
      !ctx.unit ||
      !ctx.verifiedAt ||
      !boundAt ||
      boundAt.getTime() !== ctx.verifiedAt.getTime() ||
      call.residentId !== ctx.resident.id ||
      call.unitId !== ctx.unit.id ||
      call.lookupEvidence !== ctx.lookupEvidence ||
      call.historyBoundary !== ctx.historyBoundary ||
      (call.pmsIdentityStamp ?? null) !== (ctx.pmsIdentityStamp ?? null) ||
      !(await residentIdentityAvailable(
        tx,
        ctx.orgId,
        ctx.resident.id,
        ctx.unit.id,
        ctx.verifiedAt,
      )) ||
      (ctx.pmsIdentityStamp ?? null) !==
        (await residentIdentityStamp(tx, ctx.orgId, ctx.resident.id))
    )
      throw new Error("identity expired");
    identity = "verified";
  }
  return {
    call,
    snapshot,
    snapshotHash: createHash("sha256").update(call.sessionConfigSnapshot).digest("hex"),
    identity,
  };
}

export async function beginCustomMessageIntent(
  db: Db,
  scope: CustomMessageScope,
  previousKey: string | null,
): Promise<string> {
  return db.transaction(async (tx) => {
    const state = await current(tx, scope);
    const revision = state.snapshot.revision;
    if (
      revision.propertyId !== scope.ctx.property.id ||
      !revision.lineId ||
      !Number.isSafeInteger(revision.revision) ||
      revision.revision < 1 ||
      !revision.workflows?.some(
        (w) => w.id === scope.workflowId && w.kind === "custom" && w.enabled,
      )
    )
      throw new Error("workflow unavailable");
    const [existing] = await tx
      .select()
      .from(officeMessageIntents)
      .where(eq(officeMessageIntents.callId, scope.ctx.callId));
    if ((existing?.intentKey ?? null) !== previousKey) throw new Error("intent changed");
    const spoken = await spokenTurns(tx, scope.ctx.callId);
    const boundary = parseHistoryBoundary(state.call.historyBoundary);
    const tools = await tx
      .select({ id: callTurns.id })
      .from(callTurns)
      .where(and(eq(callTurns.callId, scope.ctx.callId), eq(callTurns.role, "tool")));
    const transcript = spoken.map((turn) => ({
      role: turn.role === "caller" ? ("user" as const) : ("agent" as const),
      content: turn.content,
    }));
    const currentTurns =
      boundary.kind === "retell"
        ? retellBoundaryMatches(boundary, transcript, tools)
          ? cutRetellHistory(boundary, transcript, tools).transcript
          : []
        : cutDbHistory(boundary, spoken);
    const transitionCaller =
      boundary.kind === "retell" &&
      retellBoundaryMatches(boundary, transcript, tools) &&
      transcript[boundary.count - 1]?.role === "user" &&
      boundary.transitionCallerInput !== undefined &&
      transcript[boundary.count - 1]?.content.startsWith(boundary.transitionCallerInput) === true;
    if (
      !transitionCaller &&
      !currentTurns.some((turn) => turn.role === "caller" || turn.role === "user")
    )
      throw new Error("message intent evidence unavailable");
    if (existing) {
      const [message] = await tx
        .select({ id: officeMessages.id })
        .from(officeMessages)
        .where(
          and(
            eq(officeMessages.orgId, existing.orgId),
            eq(officeMessages.idempotencyKey, existing.intentKey),
          ),
        );
      if (message) {
        const count = existing.savedSpokenCount;
        if (
          count === null ||
          !existing.savedSpokenHash ||
          count > spoken.length ||
          spokenHash(spoken.slice(0, count)) !== existing.savedSpokenHash
        )
          throw new Error("spoken history changed");
        if (!spoken.slice(count).some((turn) => turn.role === "caller"))
          throw new Error("new message evidence unavailable");
      }
      if (
        !message &&
        existing.workflowEpoch === scope.workflowEpoch &&
        existing.identityEpoch === scope.ctx.identityEpoch
      )
        throw new Error("previous intent incomplete");
    }
    const intentKey = randomUUID();
    const values = {
      callId: scope.ctx.callId,
      orgId: scope.ctx.orgId,
      propertyId: scope.ctx.property.id,
      intentKey,
      lineId: revision.lineId,
      lineRevision: revision.revision,
      snapshotHash: state.snapshotHash,
      workflowId: scope.workflowId,
      workflowEpoch: scope.workflowEpoch,
      identityEpoch: scope.ctx.identityEpoch as string,
      savedSpokenCount: null,
      savedSpokenHash: null,
    };
    await tx
      .insert(officeMessageIntents)
      .values(values)
      .onConflictDoUpdate({ target: officeMessageIntents.callId, set: values });
    return intentKey;
  });
}

export async function restoreCustomMessageIntent(
  db: Db,
  scope: CustomMessageScope,
): Promise<string | null> {
  return db.transaction(async (tx) => {
    const state = await current(tx, scope);
    const [intent] = await tx
      .select()
      .from(officeMessageIntents)
      .where(eq(officeMessageIntents.callId, scope.ctx.callId));
    if (!intent) return null;
    if (
      intent.orgId !== scope.ctx.orgId ||
      intent.propertyId !== scope.ctx.property.id ||
      intent.lineId !== state.snapshot.revision.lineId ||
      intent.lineRevision !== state.snapshot.revision.revision ||
      intent.snapshotHash !== state.snapshotHash ||
      intent.workflowId !== scope.workflowId ||
      intent.workflowEpoch !== scope.workflowEpoch ||
      intent.identityEpoch !== scope.ctx.identityEpoch
    )
      throw new Error("stale intent");
    return intent.intentKey;
  });
}

export async function staleCustomMessageIntentForTransition(
  db: Db,
  scope: CustomMessageScope,
): Promise<string | null> {
  return db.transaction(async (tx) => {
    await current(tx, scope);
    const [intent] = await tx
      .select()
      .from(officeMessageIntents)
      .where(
        and(
          eq(officeMessageIntents.callId, scope.ctx.callId),
          eq(officeMessageIntents.orgId, scope.ctx.orgId),
          eq(officeMessageIntents.propertyId, scope.ctx.property.id),
        ),
      );
    if (!intent) return null;
    if (
      intent.workflowEpoch === scope.workflowEpoch &&
      intent.identityEpoch === scope.ctx.identityEpoch
    )
      throw new Error("intent is not stale");
    return intent.intentKey;
  });
}

export function createCustomMessageAdapter(
  db: Db,
  scope: CustomMessageScope,
  intentKey: string,
): CustomMessageAdapter {
  return {
    transact: (run) =>
      db.transaction(async (tx) => {
        const state = await current(tx, scope);
        const [intent] = await tx
          .select()
          .from(officeMessageIntents)
          .where(
            and(
              eq(officeMessageIntents.callId, scope.ctx.callId),
              eq(officeMessageIntents.orgId, scope.ctx.orgId),
              eq(officeMessageIntents.propertyId, scope.ctx.property.id),
            ),
          );
        const revision = state.snapshot.revision;
        if (
          !intent ||
          intent.intentKey !== intentKey ||
          intent.lineId !== revision.lineId ||
          intent.lineRevision !== revision.revision ||
          intent.snapshotHash !== state.snapshotHash ||
          intent.workflowId !== scope.workflowId ||
          intent.workflowEpoch !== scope.workflowEpoch ||
          intent.identityEpoch !== scope.ctx.identityEpoch
        )
          throw new Error("stale intent");
        return run(
          {
            snapshot: state.snapshot,
            propertyId: scope.ctx.property.id,
            activeWorkflowId: scope.workflowId,
            identity: state.identity,
          },
          async (draft) => {
            const [prior] = await tx
              .select({ id: officeMessages.id })
              .from(officeMessages)
              .where(
                and(
                  eq(officeMessages.orgId, scope.ctx.orgId),
                  state.call.channel === "voice"
                    ? eq(officeMessages.callId, state.call.id)
                    : eq(officeMessages.conversationId, state.call.id),
                  eq(officeMessages.body, draft.body),
                  ne(officeMessages.idempotencyKey, intentKey),
                ),
              )
              .limit(1);
            if (prior) throw new Error("replayed message content");
            const saved = await saveOfficeMessage(tx, {
              orgId: scope.ctx.orgId,
              propertyId: scope.ctx.property.id,
              callId: state.call.channel === "voice" ? state.call.id : null,
              conversationId: state.call.channel === "voice" ? null : state.call.id,
              idempotencyKey: intent.intentKey,
              lineId: intent.lineId,
              lineRevision: intent.lineRevision,
              workflowId: intent.workflowId,
              kind: "custom_workflow",
              ...draft,
              identityStatus: state.identity === "verified" ? "verified" : "unverified",
              residentId: state.identity === "verified" ? (scope.ctx.resident?.id ?? null) : null,
              unitId: state.identity === "verified" ? (scope.ctx.unit?.id ?? null) : null,
            });
            if (saved.created) {
              const spoken = await spokenTurns(tx, scope.ctx.callId);
              await tx
                .update(officeMessageIntents)
                .set({
                  savedSpokenCount: spoken.length,
                  savedSpokenHash: spokenHash(spoken),
                })
                .where(
                  and(
                    eq(officeMessageIntents.callId, scope.ctx.callId),
                    eq(officeMessageIntents.intentKey, intentKey),
                  ),
                );
            }
          },
        );
      }),
  };
}
