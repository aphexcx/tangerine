import { emergencyDisposition } from "../agent/emergency.js";
import { statedLookupFromTools, statedSelectionFromTools } from "../agent/history.js";
import type { CallContext } from "../agent/types.js";
import type { Fence } from "../calls/fence.js";
import type { CallStore, CallWithContext } from "../calls/store.js";
import { subjectSafeOrders, verifiedLookupAt } from "../channels/context.js";
import {
  cutRetellHistory,
  parseHistoryBoundary,
  retellBoundaryMatches,
} from "../channels/history-boundary.js";
import { profileFor } from "../channels/types.js";
import type { CallTurn } from "../db/schema.js";
import { configuredSession } from "../lines/config.js";
import type { ResponseRequest, Utterance } from "./protocol.js";
import { type StrayTurn, strayCallerTurn } from "./stray-turn.js";

export type RetellTurnSession = {
  readonly store: Pick<CallStore, "authorizeIdentity">;
  readonly callId: string;
  readonly providerCallId: string;
  readonly identityEpoch: string;
  readonly emergencyTransferNumber?: string | undefined;
  readonly fence?: Fence | undefined;
};

export function pendingEmergencyCallback(
  call: CallWithContext["call"],
  emergencyTransferNumber: string | null,
): boolean {
  return (
    call.handoffReason === "emergency" &&
    emergencyDisposition(call.handoffData, emergencyTransferNumber).needsCallback
  );
}

export async function retellTurnInput(
  session: RetellTurnSession,
  request: ResponseRequest,
  ctx: CallWithContext,
  persisted: CallTurn[],
  options: {
    emergencyEvidence: Utterance[] | undefined;
    emergencyWorkflow: Promise<boolean>;
    pendingEmergency: boolean;
    onIdentityChecked?: () => void;
  },
): Promise<{
  context: CallContext;
  callerText: string;
  emergencyHistory: boolean;
  stray?: StrayTurn["kind"];
}> {
  const configured = configuredSession(ctx.call.sessionConfigSnapshot, ctx.call.propertyId);
  const boundary = parseHistoryBoundary(ctx.call.historyBoundary);
  const prior = [...request.transcript];
  const last = prior.at(-1);
  const toolTurns = persisted.filter((turn) => turn.role === "tool");
  const verifiedAt =
    boundary.kind === "retell"
      ? verifiedLookupAt(ctx.call.lookupEvidence, ctx.resident, ctx.unit)
      : undefined;
  const verified =
    ctx.resident !== null &&
    ctx.unit !== null &&
    verifiedAt !== undefined &&
    (await session.store.authorizeIdentity(
      ctx.call.orgId,
      ctx.resident.id,
      ctx.unit.id,
      verifiedAt,
      ctx.call.pmsIdentityStamp,
      ctx.call.id,
      ctx.call.lookupEvidence ?? undefined,
      ctx.call.historyBoundary ?? undefined,
    ));
  options.onIdentityChecked?.();
  const invalidated = !verified;
  const historySafe =
    verified ||
    (!ctx.call.lookupEvidence &&
      (boundary.kind === "fresh" || (configured && boundary.kind === "retell")));
  const triggerTexts: string[] = [];
  if (
    configured &&
    historySafe &&
    boundary.kind === "retell" &&
    prior.length >= boundary.count &&
    retellBoundaryMatches(boundary, prior, toolTurns)
  ) {
    const inputs = boundary.triggerInputs ?? boundary.callerInputs?.slice(-1) ?? [];
    for (let back = 1; back <= Math.min(boundary.count, inputs.length); back += 1) {
      const spokenTurn = prior[boundary.count - back];
      const stored = inputs[inputs.length - back];
      if (spokenTurn?.role !== "user" || !stored) break;
      if (back === 1 ? !spokenTurn.content.startsWith(stored) : spokenTurn.content !== stored)
        break;
      triggerTexts.unshift(stored);
    }
  }
  const triggered =
    configured &&
    boundary.kind === "retell" &&
    prior.length === boundary.count &&
    triggerTexts.length > 1;
  const callerText =
    request.interaction_type === "reminder_required"
      ? "[The caller has gone quiet. Check in briefly; do not repeat completed actions.]"
      : last?.role === "user"
        ? triggered
          ? triggerTexts.join(" ")
          : ((configured ? last : prior.pop())?.content ?? "")
        : "[Continue briefly from the spoken transcript.]";
  const turns = prior.map((turn, seq) => ({
    id: `spoken-${seq}`,
    callId: session.callId,
    seq,
    role: turn.role === "user" ? ("caller" as const) : ("agent" as const),
    content: turn.content,
    lang: null,
    interrupted: false,
    toolName: null,
    toolInput: null,
    toolOutput: null,
    durationMs: null,
    createdAt: ctx.call.startedAt,
  }));
  const safe = historySafe
    ? cutRetellHistory(boundary, prior, toolTurns)
    : { transcript: [], tools: [] };
  const currentInSafe =
    configured &&
    request.interaction_type !== "reminder_required" &&
    last?.role === "user" &&
    safe.transcript.at(-1) === last;
  const emergencyHistory =
    options.emergencyEvidence ??
    (configured && (await options.emergencyWorkflow) ? request.transcript : undefined);
  const safeTurns = emergencyHistory
    ? emergencyHistory
        .filter((turn) => turn.role === "user")
        .map((turn, seq) => ({
          id: `emergency-${seq}`,
          callId: session.callId,
          seq,
          role: "caller" as const,
          content: turn.content,
          lang: null,
          interrupted: false,
          toolName: null,
          toolInput: null,
          toolOutput: null,
          durationMs: null,
          createdAt: ctx.call.startedAt,
        }))
    : safe.transcript.length
      ? turns.slice(-safe.transcript.length, currentInSafe ? -1 : undefined)
      : [];
  const reminder = request.interaction_type === "reminder_required";
  const current = !reminder && last?.role === "user" ? 1 : 0;
  const matched =
    boundary.kind === "retell" &&
    prior.length >= boundary.count &&
    retellBoundaryMatches(boundary, prior, toolTurns);
  const hidden =
    configured && historySafe && boundary.kind === "retell" && !emergencyHistory
      ? (matched ? prior.slice(0, boundary.count) : prior)
          .filter((turn) => turn.role === "user")
          .map((turn) => turn.content)
      : [];
  const shown = !matched
    ? current
    : prior.length === boundary.count
      ? reminder
        ? 0
        : triggered
          ? triggerTexts.length
          : current
      : triggerTexts.length && boundary.count > 0
        ? triggerTexts.length
        : 0;
  const earlierCallerTurns = hidden.slice(0, Math.max(0, hidden.length - shown));
  const restoring = configured && historySafe && !verified && boundary.kind === "retell";
  const lookup = restoring ? statedLookupFromTools(toolTurns, ctx.call.id) : undefined;
  const boundaryTurn = boundary.kind === "retell" ? turns[boundary.count - 1] : undefined;
  const trigger =
    boundary.kind === "retell" &&
    prior.length > boundary.count &&
    boundaryTurn &&
    triggerTexts.length
      ? { ...boundaryTurn, content: triggerTexts.join(" ") }
      : undefined;
  const { selection, lookupBeforeSelection } = restoring
    ? statedSelectionFromTools(
        toolTurns,
        ctx.call.id,
        emergencyHistory
          ? matched
            ? prior.slice(0, boundary.count).filter((turn) => turn.role === "user").length
            : 0
          : earlierCallerTurns.length +
              (trigger || (matched && prior.length === boundary.count && current) ? 1 : 0),
      )
    : { lookupBeforeSelection: false };
  const statedLookup =
    lookup && lookupBeforeSelection && selection ? { ...lookup, beforeSelection: true } : lookup;
  const stray =
    request.interaction_type === "response_required" &&
    last?.role === "user" &&
    !triggered &&
    !emergencyHistory &&
    !options.pendingEmergency
      ? strayCallerTurn(request.transcript)
      : null;
  return {
    ...(stray ? { stray: stray.kind } : {}),
    context: {
      callId: ctx.call.id,
      workflowSelectionEnabled: configured,
      legacySessionValidated: !configured,
      callSid: null,
      channel: "voice",
      profile: profileFor("voice"),
      provider: "retell",
      providerCallId: session.providerCallId,
      identityEpoch: session.identityEpoch,
      retellTranscript: request.transcript,
      orgId: ctx.call.orgId,
      property: {
        ...ctx.property,
        emergencyContactPhone: session.emergencyTransferNumber ?? null,
      },
      resident: emergencyHistory || invalidated ? null : ctx.resident,
      unit: emergencyHistory || invalidated ? null : ctx.unit,
      openWorkOrders:
        configured || invalidated || !ctx.resident || !ctx.unit
          ? []
          : subjectSafeOrders(ctx.openWorkOrders, ctx.call.id, ctx.resident.id, ctx.unit.id),
      recognition: configured
        ? { tier: "anonymous", reason: "disabled" }
        : invalidated && !historySafe
          ? { tier: "anonymous", reason: "stale" }
          : ctx.recognition,
      callerVerified: emergencyHistory ? false : verified,
      lookupAttempts: ctx.call.lookupAttempts,
      ...(!emergencyHistory && !invalidated && verifiedAt
        ? {
            verifiedAt,
            lookupEvidence: ctx.call.lookupEvidence ?? undefined,
            historyBoundary: ctx.call.historyBoundary ?? undefined,
          }
        : {}),
      pmsIdentityStamp: emergencyHistory || invalidated ? null : ctx.call.pmsIdentityStamp,
      pendingEmergencyCallback: options.pendingEmergency,
      ...((invalidated || emergencyHistory) && options.pendingEmergency
        ? {
            emergencyCallbackContextSanitized: true,
          }
        : {}),
      priorTurns: emergencyHistory ? safeTurns : trigger ? [trigger, ...safeTurns] : safeTurns,
      ...(earlierCallerTurns.length ? { earlierCallerTurns } : {}),
      ...(statedLookup ? { statedLookup } : {}),
      ...(selection ? { statedSelection: selection } : {}),
      priorToolTurns: emergencyHistory ? [] : safe.tools,
      fromNumber: ctx.call.fromNumber,
      startedAt: ctx.call.startedAt,
      toolPolicy: "single_call_work_order",
      ...(session.fence ? { fence: session.fence } : {}),
    },
    callerText: stray?.text ?? callerText,
    emergencyHistory: emergencyHistory !== undefined,
  };
}
