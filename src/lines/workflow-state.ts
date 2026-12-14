import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { assertFence, type Fence } from "../calls/fence.js";
import {
  cutRetellHistory,
  dbHistoryBoundary,
  type HistoryBoundary,
  parseHistoryBoundary,
  type RetellRevisionShape,
  type RetellUtterance,
  retellBoundaryMatches,
  retellHistoryBoundary,
  retellRevisionShape,
} from "../channels/history-boundary.js";
import type { Db } from "../db/client.js";
import {
  callEmergencyIntents,
  calls,
  callTurns,
  callWorkflowSwitches,
  callWorkflows,
  type WorkflowSelector,
  workOrders,
} from "../db/schema.js";
import { enqueueWebhookEvent, enqueueWorkOrderUpdated } from "../webhooks/enqueue.js";
import { validateSessionSnapshot } from "./config.js";

export const TRANSFER_CHECK_EMERGENCY_TITLE = "Emergency reported before a transfer";

export class WorkflowSelectionError extends Error {
  constructor(
    readonly category: string,
    message = "Workflow context unavailable",
    readonly revision?: RetellRevisionShape,
  ) {
    super(message);
  }
}

export type SwitchTurn = { id: string; role: string; content: string };

export type SwitchBoundary =
  | { kind: "boundary"; boundary: HistoryBoundary; revision?: RetellRevisionShape }
  | { kind: "invalid_history_boundary" }
  | { kind: "history_mismatch"; revision: RetellRevisionShape };

export function workflowsUsedBefore(
  previous: HistoryBoundary,
  activeWorkflowId: string | null,
): string[] {
  return [
    ...new Set([
      ...(previous.kind === "retell" || previous.kind === "db"
        ? (previous.usedWorkflowIds ?? [])
        : []),
      ...(activeWorkflowId !== null && !(previous.kind === "db" && previous.workflowHistoryCleared)
        ? [activeWorkflowId]
        : []),
    ]),
  ];
}

export function retellSwitchBoundary(input: {
  previous: HistoryBoundary;
  transcript: readonly RetellUtterance[];
  turns: readonly SwitchTurn[];
  activeWorkflowId: string | null;
  routingEmergencyDetected: boolean;
}): SwitchBoundary {
  const { previous, transcript } = input;
  if (previous.kind !== "fresh" && previous.kind !== "retell")
    return { kind: "invalid_history_boundary" };
  const tools = input.turns.filter((turn) => turn.role === "tool");
  let revision: RetellRevisionShape | undefined;
  if (previous.kind === "retell" && !retellBoundaryMatches(previous, transcript, tools)) {
    const persisted = input.turns.flatMap<RetellUtterance>((turn) =>
      turn.role === "caller"
        ? [{ role: "user", content: turn.content }]
        : turn.role === "agent"
          ? [{ role: "agent", content: turn.content }]
          : [],
    );
    revision = retellRevisionShape(
      previous.count,
      retellBoundaryMatches(previous, persisted, tools) ? persisted.slice(0, previous.count) : null,
      transcript,
    );
    if (transcript.length < previous.count) return { kind: "history_mismatch", revision };
  }
  const last = transcript.at(-1);
  const cut = revision
    ? last?.role === "user"
      ? [last]
      : []
    : cutRetellHistory(previous, transcript, tools).transcript;
  const callerInputs = [
    ...(previous.kind === "retell" ? (previous.callerInputs ?? []) : []),
    ...cut.filter((turn) => turn.role === "user").map((turn) => turn.content),
  ];
  const triggerInputs: string[] = [];
  for (const turn of cut.toReversed()) {
    if (turn.role !== "user" || triggerInputs.length === 3) break;
    triggerInputs.unshift(turn.content);
  }
  const switching = input.activeWorkflowId !== null;
  const boundary = retellHistoryBoundary(
    transcript,
    tools,
    callerInputs,
    switching && last?.role === "user" ? last.content : undefined,
    switching,
    workflowsUsedBefore(previous, input.activeWorkflowId),
    input.routingEmergencyDetected,
    triggerInputs,
  );
  return revision ? { kind: "boundary", boundary, revision } : { kind: "boundary", boundary };
}

export async function transitionWorkflow(
  db: Db,
  input: {
    callId: string;
    orgId: string;
    propertyId: string;
    expectedEpoch: string;
    workflowId: string;
    allowedCollectionIds: ReadonlySet<string>;
    fence?: Fence;
    retellTranscript?: RetellUtterance[];
    routingEmergencyDetected?: boolean;
    selectedBy?: WorkflowSelector;
    openingOnly?: true;
    turn?: {
      input: Record<string, unknown>;
      output: { output: string } & Record<string, unknown>;
      startedAt: number;
    };
  },
): Promise<{
  epoch: string;
  workflowId: string;
  changed: boolean;
  fromWorkflowId?: string | null;
  turnIndex?: number;
  historyBoundary?: string;
  historyRevision?: RetellRevisionShape;
}> {
  if (!input.expectedEpoch || !input.workflowId)
    throw new WorkflowSelectionError("missing_context");
  return db.transaction(async (tx) => {
    if (input.fence && input.fence.callId !== input.callId)
      throw new WorkflowSelectionError("invalid_fence");
    if (input.fence) await assertFence(tx, input.fence);
    const [call] = await tx
      .select()
      .from(calls)
      .where(
        and(
          eq(calls.id, input.callId),
          eq(calls.orgId, input.orgId),
          eq(calls.propertyId, input.propertyId),
        ),
      );
    if (call?.status !== "in_progress") throw new WorkflowSelectionError("call_unavailable");
    if (call.identityEpoch !== input.expectedEpoch) throw new WorkflowSelectionError("stale_epoch");
    if (call.pendingEmergencyCallback || call.handoffReason === "emergency")
      throw new WorkflowSelectionError("emergency_in_progress");
    const [emergency] = await tx
      .select()
      .from(callEmergencyIntents)
      .where(eq(callEmergencyIntents.callId, call.id));
    if (emergency)
      throw new WorkflowSelectionError("emergency_in_progress", "Emergency in progress");
    const parsed = validateSessionSnapshot(call.sessionConfigSnapshot, input.propertyId);
    if (parsed.kind !== "configured") throw new WorkflowSelectionError("invalid_snapshot");
    const [current] = await tx
      .select()
      .from(callWorkflows)
      .where(eq(callWorkflows.callId, call.id));
    if (current && input.openingOnly) throw new WorkflowSelectionError("not_opening");
    const source = current
      ? parsed.revision.workflows.find((candidate) => candidate.id === current.workflowId)
      : null;
    if (current && !source?.enabled)
      throw new WorkflowSelectionError("active_workflow_unavailable");
    const workflow = parsed.revision.workflows.find(
      (candidate) => candidate.id === input.workflowId,
    );
    if (!workflow?.enabled)
      throw new WorkflowSelectionError("workflow_unavailable", "Workflow unavailable");
    if (
      input.routingEmergencyDetected &&
      (workflow.kind !== "builtin" || workflow.builtinId !== "emergencies")
    )
      throw new WorkflowSelectionError(
        "emergency_workflow_unavailable",
        "Emergency workflow unavailable",
      );
    if (input.routingEmergencyDetected) {
      await tx
        .insert(callEmergencyIntents)
        .values({ callId: call.id, emergencyType: "routing_detected" })
        .onConflictDoNothing();
      const said = (input.retellTranscript ?? [])
        .filter((turn) => turn.role === "user")
        .slice(-3)
        .map((turn) => turn.content)
        .join(" ")
        .slice(-1500);
      const [previous] = await tx
        .select()
        .from(workOrders)
        .where(
          and(
            eq(workOrders.callId, call.id),
            eq(workOrders.title, TRANSFER_CHECK_EMERGENCY_TITLE),
            isNull(workOrders.residentId),
            isNull(workOrders.triageId),
          ),
        )
        .orderBy(asc(workOrders.createdAt), asc(workOrders.id))
        .limit(1);
      if (previous) {
        const [updated] = await tx
          .update(workOrders)
          .set({
            description: `${previous.description}\n\nThe transfer check found an emergency again.${said ? `\nCaller said: ${said}` : ""}`,
            updatedAt: new Date(),
          })
          .where(eq(workOrders.id, previous.id))
          .returning();
        if (!updated) throw new Error("work order update returned no row");
        await enqueueWorkOrderUpdated(tx, updated, ["description"], {
          origin: "agent",
          channel: "voice",
        });
      } else {
        const [order] = await tx
          .insert(workOrders)
          .values({
            orgId: call.orgId,
            propertyId: call.propertyId,
            callId: call.id,
            status: "open",
            category: "safety",
            priority: "emergency",
            title: TRANSFER_CHECK_EMERGENCY_TITLE,
            description: `The transfer check found an emergency before the caller was connected.${said ? `\nCaller said: ${said}` : ""}\n\nIdentity unverified.${call.fromNumber ? `\nUnconfirmed caller ID: ${call.fromNumber}` : ""}`,
          })
          .returning();
        if (!order) throw new Error("work order insert returned no row");
        await enqueueWebhookEvent(
          tx,
          call.orgId,
          "work_order.created",
          { workOrder: order },
          { origin: "agent", channel: "voice" },
        );
      }
    }
    if (current?.workflowId === workflow.id) {
      const boundary = parseHistoryBoundary(call.historyBoundary);
      if (boundary.kind === "db" && boundary.workflowHistoryCleared) {
        const { workflowHistoryCleared: _, ...rest } = boundary;
        const historyBoundary = JSON.stringify(rest);
        await tx.update(calls).set({ historyBoundary }).where(eq(calls.id, call.id));
        return {
          epoch: call.identityEpoch,
          workflowId: workflow.id,
          changed: false,
          historyBoundary,
        };
      }
      return { epoch: call.identityEpoch, workflowId: workflow.id, changed: false };
    }
    const transitions = {
      opening: ["builtin", "custom"],
      builtin: ["builtin", "custom"],
      custom: ["builtin", "custom"],
    } as const;
    if (!transitions[source?.kind ?? "opening"].some((kind) => kind === workflow.kind)) {
      throw new WorkflowSelectionError("transition_unavailable", "Workflow transition unavailable");
    }
    const epoch = randomUUID();
    let historyBoundary = call.historyBoundary;
    let historyRevision: RetellRevisionShape | undefined;
    const [lastTurn] = await tx
      .select({ seq: callTurns.seq })
      .from(callTurns)
      .where(eq(callTurns.callId, call.id))
      .orderBy(desc(callTurns.seq))
      .limit(1);
    const spokenTurns = await tx
      .select({ id: callTurns.id })
      .from(callTurns)
      .where(and(eq(callTurns.callId, call.id), inArray(callTurns.role, ["caller", "agent"])));
    const turnIndex = input.retellTranscript?.length ?? spokenTurns.length;
    const previous = parseHistoryBoundary(call.historyBoundary);
    if (input.retellTranscript) {
      const turns = await tx
        .select({ id: callTurns.id, role: callTurns.role, content: callTurns.content })
        .from(callTurns)
        .where(eq(callTurns.callId, call.id))
        .orderBy(asc(callTurns.seq));
      const next = retellSwitchBoundary({
        previous,
        transcript: input.retellTranscript,
        turns,
        activeWorkflowId: current?.workflowId ?? null,
        routingEmergencyDetected: input.routingEmergencyDetected ?? false,
      });
      if (next.kind === "invalid_history_boundary")
        throw new WorkflowSelectionError("invalid_history_boundary");
      if (next.kind === "history_mismatch")
        throw new WorkflowSelectionError("history_mismatch", undefined, next.revision);
      historyBoundary = JSON.stringify(next.boundary);
      historyRevision = next.revision;
    } else {
      historyBoundary = JSON.stringify(
        dbHistoryBoundary(
          lastTurn?.seq ?? -1,
          Boolean(current),
          workflowsUsedBefore(previous, current?.workflowId ?? null),
        ),
      );
    }
    await tx
      .update(calls)
      .set({ identityEpoch: epoch, historyBoundary })
      .where(eq(calls.id, call.id));
    await tx
      .insert(callWorkflows)
      .values({ callId: call.id, workflowId: workflow.id })
      .onConflictDoUpdate({ target: callWorkflows.callId, set: { workflowId: workflow.id } });
    const [lastSwitch] = await tx
      .select({ seq: callWorkflowSwitches.seq })
      .from(callWorkflowSwitches)
      .where(eq(callWorkflowSwitches.callId, call.id))
      .orderBy(desc(callWorkflowSwitches.seq))
      .limit(1);
    await tx.insert(callWorkflowSwitches).values({
      callId: call.id,
      seq: (lastSwitch?.seq ?? -1) + 1,
      fromWorkflowId: current?.workflowId ?? null,
      toWorkflowId: workflow.id,
      turnIndex,
      selectedBy: input.selectedBy ?? "model",
    });
    if (input.turn)
      await tx.insert(callTurns).values({
        callId: call.id,
        seq: (lastTurn?.seq ?? -1) + 1,
        role: "tool",
        content: input.turn.output.output,
        toolName: "select_workflow",
        toolInput: input.turn.input,
        toolOutput: input.turn.output,
        durationMs: Math.round(performance.now() - input.turn.startedAt),
      });
    return {
      epoch,
      workflowId: workflow.id,
      changed: true,
      fromWorkflowId: current?.workflowId ?? null,
      turnIndex,
      ...(historyRevision ? { historyRevision } : {}),
    };
  });
}
