import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { transition as emergencyTransition } from "../agent/emergency-lifecycle.js";
import type { ModelRequestRecord } from "../agent/physical-call.js";
import { FIRE_SAFETY_NOTICE } from "../agent/speech.js";
import { checkedSelection } from "../agent/tools.js";
import type { HandoffReason } from "../agent/types.js";
import { verifiedLookupAt } from "../channels/context.js";
import {
  parseHistoryBoundary,
  type RetellUtterance,
  reanchorRetellBoundary,
} from "../channels/history-boundary.js";
import type { Db, Tx } from "../db/client.js";
import {
  type Call,
  type CallProvider,
  type CallStatus,
  type CallTurn,
  callEmergencyIntents,
  callInitializations,
  callModelRequests,
  callSessionAnchors,
  calls,
  callTurns,
  callWorkflows,
  externalIds,
  type Property,
  properties,
  type Resident,
  residentPhones,
  residents,
  type TriageStatus,
  type TurnRole,
  type Unit,
  units,
  type WorkOrder,
  workOrders,
} from "../db/schema.js";
import { runAfterCommit } from "../db/sqlite.js";
import {
  type CallerRecognition,
  greetingFirstName,
  recognizeCaller,
  residentIdentityAvailable,
  residentIdentityStamp,
} from "../integrations/pms/recognition.js";
import {
  configuredSession,
  InvalidSessionSnapshotError,
  type LineSnapshot,
  loadLineSnapshot,
  resolveLineSnapshot,
  validateSessionSnapshot,
} from "../lines/config.js";
import { confirmedDepartment, isOfficeOpen } from "../lines/routing.js";
import { transitionWorkflow } from "../lines/workflow-state.js";
import { getFacts } from "../listings/search.js";
import type { Logger } from "../logger.js";
import type { Metrics } from "../metrics.js";
import { HANDOFF_REASONS, RECOGNITION_REASONS } from "../telemetry/catalog.js";
import { recordUsage } from "../telemetry/usage.js";
import { transition } from "../triage/triage-lifecycle.js";
import { enqueueCallCompleted } from "../webhooks/enqueue.js";
import { assertFence, type Fence } from "./fence.js";
import { assertCallTransition } from "./state.js";

const KNOWN_RECOGNITION_REASON = new Set<string>(RECOGNITION_REASONS);
const KNOWN_HANDOFF_REASON = new Set<string>(HANDOFF_REASONS);

function lookupResult(
  recognition: CallerRecognition,
): "matched" | "not_found" | "mismatch" | "error" {
  if (recognition.tier === "recognized") return "matched";
  switch (recognition.reason) {
    case "error":
    case "timeout":
      return "error";
    case "other_property":
    case "shared":
    case "work_phone":
      return "mismatch";
    default:
      return "not_found";
  }
}

export type NewTurn = {
  role: TurnRole;
  content: string;
  lang?: string | null;
  interrupted?: boolean;
  toolName?: string | null;
  toolInput?: Record<string, unknown> | null;
  toolOutput?: unknown;
  durationMs?: number | null;
};

export type RetellTurn = { role: "caller" | "agent"; content: string };

export type IdentityEpoch = string;

function assertIdentityEpoch(
  call: Pick<Call, "identityEpoch"> | undefined,
  epoch: IdentityEpoch,
  log?: Logger,
): void {
  if (!epoch || !call || call.identityEpoch !== epoch) {
    log?.warn({ reason: "stale_identity_epoch" }, "identity epoch rejected");
    throw new Error("Identity epoch mismatch");
  }
}

export const TRIAGE_LEASE_MS = 15 * 60_000;
export const TRIAGE_LEASE_RENEW_MS = TRIAGE_LEASE_MS / 3;

export type CallWithContext = {
  call: Call;
  property: Property;
  resident: Resident | null;
  unit: Unit | null;
  openWorkOrders: WorkOrder[];
  recognition: CallerRecognition;
};

export type InboundCall = Call & { inserted: boolean; recognition: CallerRecognition };

export class SessionInitializationError extends Error {
  constructor() {
    super("Session initialization incomplete");
    this.name = "SessionInitializationError";
  }
}

const INITIALIZATION_LEASE_MS = 2_000;

export class CallStore {
  constructor(
    private readonly db: Db,
    private readonly metrics?: Pick<
      Metrics,
      | "callerRecognition"
      | "callerLookupSeconds"
      | "leaseFenceRejected"
      | "callsStarted"
      | "handoffs"
    >,
    private readonly verifyLive?: (input: {
      orgId: string;
      residentId: string;
      unitId: string;
    }) => Promise<boolean>,
    private readonly log?: Logger,
  ) {}

  async routingDecision(
    callId: string,
    transcript: readonly { role: "agent" | "user"; content: string }[],
  ) {
    const [call] = await this.db.select().from(calls).where(eq(calls.id, callId));
    if (
      !call ||
      call.status !== "in_progress" ||
      call.handoffReason === "emergency" ||
      call.pendingEmergencyCallback ||
      !call.sessionConfigSnapshot
    )
      return null;
    const snapshot = validateSessionSnapshot(call.sessionConfigSnapshot, call.propertyId);
    if (snapshot.kind !== "configured" || !snapshot.revision.routing) return null;
    const [active] = await this.db
      .select()
      .from(callWorkflows)
      .where(eq(callWorkflows.callId, callId));
    const workflow = snapshot.revision.workflows.find(
      (item) => item.id === active?.workflowId && item.enabled,
    );
    if (workflow?.kind !== "custom" || workflow.outcome !== "transfer") return null;
    const department = confirmedDepartment(snapshot.revision.routing.departments, transcript);
    if (!department || department.id !== workflow.departmentId) return null;
    const [owned] = await this.db
      .select({ id: properties.id })
      .from(properties)
      .where(and(eq(properties.orgId, call.orgId), eq(properties.phoneNumber, department.number)));
    if (owned) return { department, open: false, call, snapshot: call.sessionConfigSnapshot };
    const [property] = await this.db
      .select()
      .from(properties)
      .where(and(eq(properties.id, call.propertyId), eq(properties.orgId, call.orgId)));
    if (!property) return null;
    const facts = await getFacts(this.db, call.propertyId);
    return {
      department,
      open: isOfficeOpen(
        department.officeHours ?? facts.facts?.officeHours ?? null,
        property.timezone,
        new Date(),
      ),
      call,
      snapshot: call.sessionConfigSnapshot,
    };
  }

  async routeToEmergency(
    callId: string,
    orgId: string,
    propertyId: string,
    epoch: string,
    transcript: { role: "agent" | "user"; content: string }[],
    fence?: Fence,
  ) {
    const call = await this.findById(callId);
    if (!call?.sessionConfigSnapshot) throw new Error("Emergency workflow unavailable");
    const snapshot = validateSessionSnapshot(call.sessionConfigSnapshot, propertyId);
    const emergency = snapshot.revision.workflows.find(
      (item) => item.kind === "builtin" && item.builtinId === "emergencies" && item.enabled,
    );
    if (!emergency) throw new Error("Emergency workflow unavailable");
    return transitionWorkflow(this.db, {
      callId,
      orgId,
      propertyId,
      expectedEpoch: epoch,
      workflowId: emergency.id,
      selectedBy: "routing_check",
      allowedCollectionIds: new Set(),
      retellTranscript: transcript,
      routingEmergencyDetected: true,
      ...(fence ? { fence } : {}),
    });
  }

  async openingRoutable(callId: string): Promise<boolean> {
    const [call] = await this.db.select().from(calls).where(eq(calls.id, callId));
    if (
      call?.status !== "in_progress" ||
      call.pendingEmergencyCallback ||
      call.handoffReason !== null
    )
      return false;
    const [active] = await this.db
      .select()
      .from(callWorkflows)
      .where(eq(callWorkflows.callId, callId));
    const [intent] = await this.db
      .select()
      .from(callEmergencyIntents)
      .where(eq(callEmergencyIntents.callId, callId));
    return !active && !intent;
  }

  async commitRoutedOpening(input: {
    callId: string;
    orgId: string;
    propertyId: string;
    epoch: string;
    workflowId: string;
    transcript: { role: "agent" | "user"; content: string }[];
    callerName?: string | null;
    callerUnit?: string | null;
    fence?: Fence;
  }) {
    const startedAt = performance.now();
    const { output, caller } = checkedSelection(
      input.transcript.filter((turn) => turn.role === "user").map((turn) => turn.content),
      input.callerName,
      input.callerUnit,
      false,
    );
    return transitionWorkflow(this.db, {
      callId: input.callId,
      orgId: input.orgId,
      propertyId: input.propertyId,
      expectedEpoch: input.epoch,
      workflowId: input.workflowId,
      selectedBy: "router",
      openingOnly: true,
      allowedCollectionIds: new Set(),
      retellTranscript: input.transcript,
      ...(caller.caller
        ? {
            turn: {
              startedAt,
              input: {
                workflow_id: input.workflowId,
                caller_name: input.callerName,
                caller_unit: input.callerUnit,
              },
              output: { output, isError: false, ...caller },
            },
          }
        : {}),
      ...(input.fence ? { fence: input.fence } : {}),
    });
  }

  async fireSafetyNotice(callId: string): Promise<string | null> {
    const [row] = await this.db
      .select({
        enabled: properties.fireSafetyNoticeEnabled,
        text: properties.fireSafetyNoticeText,
      })
      .from(calls)
      .innerJoin(
        properties,
        and(eq(properties.id, calls.propertyId), eq(properties.orgId, calls.orgId)),
      )
      .where(eq(calls.id, callId));
    if (!row) return FIRE_SAFETY_NOTICE;
    return row.enabled ? (row.text ?? FIRE_SAFETY_NOTICE) : null;
  }

  async isEmergencyWorkflow(callId: string): Promise<boolean> {
    const [call] = await this.db.select().from(calls).where(eq(calls.id, callId));
    if (!call?.sessionConfigSnapshot) return false;
    const snapshot = validateSessionSnapshot(call.sessionConfigSnapshot, call.propertyId);
    const [active] = await this.db
      .select()
      .from(callWorkflows)
      .where(eq(callWorkflows.callId, callId));
    const [intent] = await this.db
      .select()
      .from(callEmergencyIntents)
      .where(eq(callEmergencyIntents.callId, callId));
    const boundary = parseHistoryBoundary(call.historyBoundary);
    if (
      intent?.emergencyType !== "routing_detected" &&
      !(
        call.handoffReason === "emergency" &&
        boundary.kind === "retell" &&
        boundary.routingEmergency
      )
    )
      return false;
    return snapshot.revision.workflows.some(
      (workflow) =>
        workflow.id === active?.workflowId &&
        workflow.kind === "builtin" &&
        workflow.builtinId === "emergencies" &&
        workflow.enabled,
    );
  }

  async beginRoutingHandoff(
    callId: string,
    epoch: string,
    snapshot: string,
    departmentId: string,
    fence?: Fence,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (fence) await this.fenced(tx, fence);
      const [call] = await tx.select().from(calls).where(eq(calls.id, callId));
      const [emergency] = await tx
        .select()
        .from(callEmergencyIntents)
        .where(eq(callEmergencyIntents.callId, callId));
      const [workflow] = await tx
        .select()
        .from(callWorkflows)
        .where(eq(callWorkflows.callId, callId));
      if (
        !call ||
        call.status !== "in_progress" ||
        call.identityEpoch !== epoch ||
        call.sessionConfigSnapshot !== snapshot ||
        call.handoffReason ||
        call.pendingEmergencyCallback ||
        emergency
      )
        return false;
      const revision = validateSessionSnapshot(snapshot, call.propertyId).revision;
      const active = revision.workflows.find(
        (item) => item.enabled && item.id === workflow?.workflowId,
      );
      if (
        active?.kind !== "custom" ||
        active.outcome !== "transfer" ||
        active.departmentId !== departmentId
      )
        return false;
      const department = revision.routing?.departments.find((item) => item.id === departmentId);
      const [property] = await tx
        .select()
        .from(properties)
        .where(and(eq(properties.id, call.propertyId), eq(properties.orgId, call.orgId)));
      if (!department || !property) return false;
      const facts = await getFacts(tx, call.propertyId);
      if (
        !isOfficeOpen(
          department.officeHours ?? facts.facts?.officeHours ?? null,
          property.timezone,
          new Date(),
        )
      )
        return false;
      await tx
        .update(calls)
        .set({
          handoffReason: "routing_transfer",
          handoffData: {
            departmentId,
            outcome: "attempted",
            attemptedAt: new Date().toISOString(),
          },
        })
        .where(eq(calls.id, callId));
      return true;
    });
  }

  async routingHandoffReturned(callId: string, epoch: string, fence?: Fence): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (fence) await this.fenced(tx, fence);
      const [call] = await tx.select().from(calls).where(eq(calls.id, callId));
      if (
        !call ||
        call.status !== "in_progress" ||
        call.identityEpoch !== epoch ||
        call.handoffReason !== "routing_transfer" ||
        call.handoffData?.outcome !== "attempted"
      )
        return false;
      await tx
        .update(calls)
        .set({ handoffData: { ...call.handoffData, outcome: "returned" } })
        .where(eq(calls.id, callId));
      return true;
    });
  }

  async cancelUnsentRoutingHandoff(callId: string, epoch: string, fence?: Fence): Promise<void> {
    await this.db.transaction(async (tx) => {
      if (fence) await this.fenced(tx, fence);
      const [call] = await tx.select().from(calls).where(eq(calls.id, callId));
      if (
        call?.identityEpoch !== epoch ||
        call.handoffReason !== "routing_transfer" ||
        call.handoffData?.outcome !== "attempted"
      )
        return;
      await tx
        .update(calls)
        .set({ handoffReason: null, handoffData: null })
        .where(eq(calls.id, callId));
    });
  }

  async assertSessionReady(call: Call, db: Db | Tx = this.db): Promise<void> {
    const pending = await db.query.callInitializations.findFirst({
      where: eq(callInitializations.callId, call.id),
    });
    if (pending) throw new SessionInitializationError();
    const current = await db.query.calls.findFirst({ where: eq(calls.id, call.id) });
    if (
      !current ||
      current.propertyId !== call.propertyId ||
      current.sessionConfigSnapshot !== call.sessionConfigSnapshot ||
      current.recognizedResidentId !== call.recognizedResidentId
    )
      throw new SessionInitializationError();
    loadLineSnapshot(call.sessionConfigSnapshot, call.propertyId);
  }

  private async completeInitialization(
    call: Call,
    owner: string,
    update: Partial<Pick<Call, "residentId" | "unitId" | "recognizedResidentId">>,
  ): Promise<Call> {
    return this.db.transaction(async (tx) => {
      const current = await tx.query.calls.findFirst({ where: eq(calls.id, call.id) });
      const pending = await tx.query.callInitializations.findFirst({
        where: eq(callInitializations.callId, call.id),
      });
      if (
        !current ||
        !pending ||
        pending.owner !== owner ||
        !Number.isFinite(pending.expiresAt.getTime()) ||
        current.status !== "in_progress" ||
        current.sessionConfigSnapshot !== call.sessionConfigSnapshot ||
        current.identityEpoch !== call.identityEpoch
      )
        throw new Error("Session initialization changed");
      loadLineSnapshot(current.sessionConfigSnapshot, current.propertyId);
      const [completed] = await tx
        .update(calls)
        .set(update)
        .where(eq(calls.id, call.id))
        .returning();
      if (!completed) throw new Error("Call disappeared during initialization");
      await tx.delete(callInitializations).where(eq(callInitializations.callId, call.id));
      return completed;
    });
  }

  private async initializeCall(
    call: Call,
    owner: string,
    initialRecognition?: CallerRecognition,
  ): Promise<{ call: Call; recognition: CallerRecognition }> {
    const snapshot = loadLineSnapshot(call.sessionConfigSnapshot, call.propertyId);
    let residentId: string | null = null;
    let unitId: string | null = null;
    if (call.provider === "twilio" && snapshot.kind === "legacy") {
      const owners = await this.db
        .select({ id: residents.id, unitId: residents.unitId })
        .from(residentPhones)
        .innerJoin(residents, eq(residents.id, residentPhones.residentId))
        .where(
          and(eq(residentPhones.orgId, call.orgId), eq(residentPhones.e164, call.fromNumber ?? "")),
        )
        .limit(2);
      if (owners.length === 1) {
        residentId = owners[0]?.id ?? null;
        unitId = owners[0]?.unitId ?? null;
      }
    }
    const recognition =
      snapshot.kind === "configured"
        ? { tier: "anonymous" as const, reason: "disabled" as const }
        : (initialRecognition ??
          (call.channel === "web_chat"
            ? { tier: "anonymous" as const, reason: "not_recognized" as const }
            : await recognizeCaller(
                this.db,
                {
                  orgId: call.orgId,
                  propertyId: call.propertyId,
                  fromNumber: call.fromNumber ?? "",
                },
                this.metrics,
              )));
    if (call.channel !== "voice" && recognition.tier === "recognized") {
      residentId = recognition.residentId;
      unitId = recognition.unitId;
    }
    const completed = await this.completeInitialization(call, owner, {
      residentId,
      unitId,
      recognizedResidentId: recognition.tier === "recognized" ? recognition.residentId : null,
    });
    if (call.channel === "voice" || recognition.tier === "recognized")
      this.countRecognition(recognition);
    this.recordConversationStart(completed, recognition);
    return { call: completed, recognition };
  }

  async recoverSessionInitialization(call: Call): Promise<Call> {
    const owner = randomUUID();
    const deadline = Date.now() + INITIALIZATION_LEASE_MS * 2;
    for (;;) {
      const pending = await this.db.query.callInitializations.findFirst({
        where: eq(callInitializations.callId, call.id),
      });
      if (!pending) {
        const current = await this.db.query.calls.findFirst({ where: eq(calls.id, call.id) });
        if (!current) throw new SessionInitializationError();
        return current;
      }
      const expiresAt = pending.expiresAt.getTime();
      if (!pending.owner || !Number.isFinite(expiresAt)) throw new SessionInitializationError();
      const now = Date.now();
      if (now >= deadline) throw new SessionInitializationError();
      if (expiresAt > now) {
        await new Promise<void>((resolve) =>
          setTimeout(resolve, Math.min(25, expiresAt - now, deadline - now)),
        );
        continue;
      }
      const claimed = await this.db.transaction(async (tx) => {
        const current = await tx.query.calls.findFirst({ where: eq(calls.id, call.id) });
        if (current?.status !== "in_progress") throw new SessionInitializationError();
        const lease = await tx.query.callInitializations.findFirst({
          where: eq(callInitializations.callId, call.id),
        });
        if (!lease) return { call: current, claimed: false };
        if (!lease.owner || !Number.isFinite(lease.expiresAt.getTime()))
          throw new SessionInitializationError();
        if (lease.expiresAt.getTime() > Date.now()) return null;
        loadLineSnapshot(current.sessionConfigSnapshot, current.propertyId);
        await tx
          .update(callInitializations)
          .set({ owner, expiresAt: new Date(Date.now() + INITIALIZATION_LEASE_MS) })
          .where(eq(callInitializations.callId, call.id));
        return { call: current, claimed: true };
      });
      if (!claimed) continue;
      return claimed.claimed ? (await this.initializeCall(claimed.call, owner)).call : claimed.call;
    }
  }

  async findPropertyByPhone(toNumber: string): Promise<Property | null> {
    const row = await this.db.query.properties.findFirst({
      where: eq(properties.phoneNumber, toNumber),
    });
    return row ?? null;
  }

  async createInbound(input: {
    orgId: string;
    propertyId: string;
    twilioCallSid: string;
    fromNumber: string;
    toNumber: string;
  }): Promise<InboundCall> {
    const existing = await this.findBySid(input.twilioCallSid);
    if (existing) {
      const call = await this.recoverSessionInitialization(existing);
      return { ...call, inserted: false, recognition: await this.storedRecognition(call) };
    }
    const sessionConfigSnapshot = JSON.stringify(resolveLineSnapshot(undefined, input.propertyId));
    const owner = randomUUID();
    const inserted = await this.db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(calls)
        .values({
          orgId: input.orgId,
          propertyId: input.propertyId,
          twilioCallSid: input.twilioCallSid,
          providerCallId: input.twilioCallSid,
          identityEpoch: randomUUID(),
          historyBoundary: '{"version":1,"kind":"fresh"}',
          sessionConfigSnapshot,
          fromNumber: input.fromNumber,
          toNumber: input.toNumber,
        })
        .onConflictDoNothing({ target: calls.twilioCallSid })
        .returning();
      if (!inserted) return null;
      loadLineSnapshot(inserted.sessionConfigSnapshot, inserted.propertyId);
      await tx.insert(callInitializations).values({
        callId: inserted.id,
        owner,
        expiresAt: new Date(Date.now() + INITIALIZATION_LEASE_MS),
      });
      return inserted;
    });
    if (inserted) {
      const { call, recognition } = await this.initializeCall(inserted, owner);
      return { ...call, inserted: true, recognition };
    }
    const raced = await this.findBySid(input.twilioCallSid);
    if (!raced) throw new Error("insert returned no row");
    const call = await this.recoverSessionInitialization(raced);
    return { ...call, inserted: false, recognition: await this.storedRecognition(call) };
  }

  private countRecognition(recognition: CallerRecognition): void {
    const reason = recognition.tier === "anonymous" ? recognition.reason : "none";
    this.metrics?.callerRecognition.add(1, {
      tier: recognition.tier,
      reason: KNOWN_RECOGNITION_REASON.has(reason) ? reason : "other",
    });
  }

  private recordConversationStart(
    call: Pick<Call, "channel" | "provider">,
    recognition: CallerRecognition,
  ): void {
    this.metrics?.callsStarted.add(1, { channel: call.channel, provider: call.provider });
    recordUsage("tangerine.call.started", {
      channel: call.channel,
      provider: call.provider,
      direction: "inbound",
    });
    recordUsage("tangerine.caller.lookup", {
      channel: call.channel,
      method: "caller_id",
      result: lookupResult(recognition),
      attempt: 1,
    });
  }

  private async storedRecognition(call: Call): Promise<CallerRecognition> {
    try {
      await this.assertSessionReady(call);
    } catch (err) {
      if (
        !(err instanceof InvalidSessionSnapshotError) &&
        !(err instanceof SessionInitializationError)
      )
        throw err;
      return { tier: "anonymous", reason: "not_recognized" };
    }
    if (loadLineSnapshot(call.sessionConfigSnapshot, call.propertyId).kind === "configured")
      return { tier: "anonymous", reason: "disabled" };
    if (call.recognitionRejected) return { tier: "anonymous", reason: "rejected" };
    if (!call.recognizedResidentId) return { tier: "anonymous", reason: "not_recognized" };
    const resident = await this.db.query.residents.findFirst({
      where: and(eq(residents.id, call.recognizedResidentId), eq(residents.orgId, call.orgId)),
    });
    const firstName = greetingFirstName(resident?.firstName ?? null);
    if (!resident?.unitId || !firstName) return { tier: "anonymous", reason: "not_recognized" };
    return { tier: "recognized", residentId: resident.id, unitId: resident.unitId, firstName };
  }

  async findBySid(twilioCallSid: string): Promise<Call | null> {
    const row = await this.db.query.calls.findFirst({
      where: eq(calls.twilioCallSid, twilioCallSid),
    });
    return row ?? null;
  }

  async findByProviderId(provider: CallProvider, providerCallId: string): Promise<Call | null> {
    const row = await this.db.query.calls.findFirst({
      where: and(eq(calls.provider, provider), eq(calls.providerCallId, providerCallId)),
    });
    return row ?? null;
  }

  async createRetellInbound(input: {
    orgId: string;
    propertyId: string;
    providerCallId: string;
    fromNumber: string;
    toNumber: string;
    startedAt: Date;
    lineSnapshot?: LineSnapshot;
    onInserted?: () => void;
  }): Promise<InboundCall> {
    const sessionConfigSnapshot = JSON.stringify(
      input.lineSnapshot ?? resolveLineSnapshot(undefined, input.propertyId),
    );
    loadLineSnapshot(sessionConfigSnapshot, input.propertyId);
    const owner = randomUUID();
    const result = await this.db.transaction(async (tx) => {
      const property = await tx.query.properties.findFirst({
        where: and(eq(properties.id, input.propertyId), eq(properties.orgId, input.orgId)),
      });
      if (!property) throw new Error("Retell property does not belong to organization");
      const [inserted] = await tx
        .insert(calls)
        .values({
          orgId: input.orgId,
          propertyId: input.propertyId,
          providerCallId: input.providerCallId,
          fromNumber: input.fromNumber,
          toNumber: input.toNumber,
          startedAt: input.startedAt,
          sessionConfigSnapshot,
          provider: "retell",
          identityEpoch: randomUUID(),
          historyBoundary: '{"version":1,"kind":"fresh"}',
          residentId: null,
          unitId: null,
        })
        .onConflictDoNothing({ target: [calls.provider, calls.providerCallId] })
        .returning();
      if (inserted) {
        loadLineSnapshot(inserted.sessionConfigSnapshot, inserted.propertyId);
        await tx.insert(callInitializations).values({
          callId: inserted.id,
          owner,
          expiresAt: new Date(Date.now() + INITIALIZATION_LEASE_MS),
        });
        return { ...inserted, inserted: true };
      }
      const existing = await tx.query.calls.findFirst({
        where: and(eq(calls.provider, "retell"), eq(calls.providerCallId, input.providerCallId)),
      });
      if (
        !existing ||
        existing.orgId !== input.orgId ||
        existing.propertyId !== input.propertyId ||
        existing.fromNumber !== input.fromNumber ||
        existing.toNumber !== input.toNumber
      ) {
        throw new Error("Retell call identity does not match existing binding");
      }
      return { ...existing, inserted: false };
    });
    if (!result.inserted) {
      const call = await this.recoverSessionInitialization(result);
      return { ...call, inserted: false, recognition: await this.storedRecognition(call) };
    }
    input.onInserted?.();
    const { call, recognition } = await this.initializeCall(result, owner);
    return { ...call, inserted: true, recognition };
  }

  async createTextCall(input: {
    orgId: string;
    propertyId: string;
    provider: "telnyx" | "web";
    providerCallId: string;
    channel: "sms" | "web_chat";
    smsNumberId?: string | null;
    fromNumber: string | null;
    toNumber: string | null;
    recognition?: CallerRecognition;
  }): Promise<Call> {
    const sessionConfigSnapshot = JSON.stringify(resolveLineSnapshot(undefined, input.propertyId));
    const owner = randomUUID();
    const inserted = await this.db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(calls)
        .values({
          orgId: input.orgId,
          propertyId: input.propertyId,
          provider: input.provider,
          providerCallId: input.providerCallId,
          channel: input.channel,
          identityEpoch: randomUUID(),
          historyBoundary: '{"version":1,"kind":"fresh"}',
          sessionConfigSnapshot,
          smsNumberId: input.smsNumberId ?? null,
          fromNumber: input.fromNumber,
          toNumber: input.toNumber,
          lastActivityAt: new Date(),
        })
        .returning();
      if (!inserted) throw new Error("text call insert returned no row");
      loadLineSnapshot(inserted.sessionConfigSnapshot, inserted.propertyId);
      await tx.insert(callInitializations).values({
        callId: inserted.id,
        owner,
        expiresAt: new Date(Date.now() + INITIALIZATION_LEASE_MS),
      });
      return inserted;
    });
    return (await this.initializeCall(inserted, owner, input.recognition)).call;
  }

  async claimGenerationLease(callId: string, leaseId: string, ttlMs: number): Promise<boolean> {
    const now = new Date();
    const [row] = await this.db
      .update(calls)
      .set({
        generationLeaseId: leaseId,
        generationLeaseExpiresAt: new Date(now.getTime() + ttlMs),
      })
      .where(
        and(
          eq(calls.id, callId),
          eq(calls.status, "in_progress"),
          sql`${calls.channel} <> 'voice'`,
          or(
            isNull(calls.generationLeaseId),
            isNull(calls.generationLeaseExpiresAt),
            lt(calls.generationLeaseExpiresAt, now),
          ),
        ),
      )
      .returning({ id: calls.id });
    return Boolean(row);
  }

  async releaseGenerationLease(callId: string, leaseId: string): Promise<void> {
    await this.db
      .update(calls)
      .set({ generationLeaseId: null, generationLeaseExpiresAt: null })
      .where(and(eq(calls.id, callId), eq(calls.generationLeaseId, leaseId)));
  }

  async touchTextCall(callId: string): Promise<void> {
    await this.db
      .update(calls)
      .set({ lastActivityAt: new Date() })
      .where(and(eq(calls.id, callId), eq(calls.status, "in_progress")));
  }

  private async replaceRetellSpokenTurns(
    tx: Tx,
    callId: string,
    turns: RetellTurn[],
  ): Promise<void> {
    const existing = await tx
      .select()
      .from(callTurns)
      .where(eq(callTurns.callId, callId))
      .orderBy(asc(callTurns.seq));
    await tx
      .delete(callTurns)
      .where(and(eq(callTurns.callId, callId), inArray(callTurns.role, ["caller", "agent"])));
    const retained: { turn: CallTurn; afterSpoken: number }[] = [];
    let spoken = 0;
    for (const turn of existing) {
      if (turn.role === "caller" || turn.role === "agent") {
        spoken++;
      } else {
        retained.push({ turn, afterSpoken: Math.min(spoken, turns.length) });
        await tx.update(callTurns).set({ seq: -retained.length }).where(eq(callTurns.id, turn.id));
      }
    }
    let seq = 0;
    let retainedIndex = 0;
    const spokenRows: (typeof callTurns.$inferInsert)[] = [];
    for (let i = 0; i <= turns.length; i++) {
      while (retained[retainedIndex]?.afterSpoken === i) {
        const entry = retained[retainedIndex];
        if (!entry) break;
        await tx.update(callTurns).set({ seq: seq++ }).where(eq(callTurns.id, entry.turn.id));
        retainedIndex++;
      }
      const turn = turns[i];
      if (turn) spokenRows.push({ callId, seq: seq++, ...turn });
    }
    if (spokenRows.length) await tx.insert(callTurns).values(spokenRows);
  }

  async syncRetellTranscript(
    callId: string,
    turns: RetellTurn[],
    fence?: Fence,
    epoch?: IdentityEpoch,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (fence) await this.fenced(tx, fence);
      const [call] = await tx.select().from(calls).where(eq(calls.id, callId));
      if (epoch !== undefined) assertIdentityEpoch(call, epoch, this.log);
      if (call?.provider !== "retell") throw new Error("Retell call not found");
      if (call.status !== "in_progress") return false;
      await this.assertSessionReady(call, tx);
      const boundary = parseHistoryBoundary(call.historyBoundary);
      if (boundary.kind === "fresh" || boundary.kind === "retell") {
        if (boundary.kind === "retell") {
          const existing = await tx
            .select()
            .from(callTurns)
            .where(eq(callTurns.callId, callId))
            .orderBy(asc(callTurns.seq));
          const previous = existing.flatMap<RetellUtterance>((turn) =>
            turn.role === "caller"
              ? [{ role: "user" as const, content: turn.content }]
              : turn.role === "agent"
                ? [{ role: "agent" as const, content: turn.content }]
                : [],
          );
          const current = turns.map((turn) => ({
            role: turn.role === "caller" ? ("user" as const) : ("agent" as const),
            content: turn.content,
          }));
          const tools = existing.filter((turn) => turn.role === "tool");
          const reanchored = reanchorRetellBoundary(boundary, previous, current, tools);
          if (reanchored) {
            await tx
              .update(calls)
              .set({ historyBoundary: JSON.stringify(reanchored.boundary) })
              .where(eq(calls.id, callId));
            this.log?.info(
              { callId, revision: reanchored.shape },
              "retell history boundary reanchored",
            );
          }
        }
        await this.replaceRetellSpokenTurns(tx, callId, turns);
      }
      return true;
    });
  }

  async finalizeRetellCall(
    callId: string,
    input: {
      status: "completed" | "failed";
      endedAt: Date;
      durationSeconds: number | null;
      turns: RetellTurn[];
      transferred?: boolean;
    },
    fence?: Fence,
    onTriageClose?: (from: TriageStatus) => void,
  ): Promise<Call | null> {
    return this.db.transaction(async (tx) => {
      if (fence) await this.fenced(tx, fence);
      const [call] = await tx.select().from(calls).where(eq(calls.id, callId));
      if (call?.provider !== "retell") throw new Error("Retell call not found");
      if (call.status !== "in_progress") return null;
      assertCallTransition(call.status, input.status);
      const decision = transition(call.triageStatus, "close");
      if (!decision.ok) throw new Error(decision.reason.message);
      const boundary = parseHistoryBoundary(call.historyBoundary);
      let validSnapshot = true;
      try {
        await this.assertSessionReady(call, tx);
      } catch (err) {
        if (
          !(err instanceof InvalidSessionSnapshotError) &&
          !(err instanceof SessionInitializationError)
        )
          throw err;
        validSnapshot = false;
        this.log?.error({ callId }, "invalid session line snapshot during Retell finalization");
      }
      if (validSnapshot && (boundary.kind === "fresh" || boundary.kind === "retell")) {
        await this.replaceRetellSpokenTurns(tx, callId, input.turns);
      }
      const [closed] = await tx
        .update(calls)
        .set({
          status: input.status,
          statedLeasingPreferences: null,
          endedAt: input.endedAt,
          durationSeconds: input.durationSeconds,
          ...(call.handoffReason === "routing_transfer" &&
          call.handoffData &&
          (input.transferred || call.handoffData.outcome === "attempted")
            ? {
                handoffData: {
                  ...call.handoffData,
                  outcome: input.transferred ? "transferred" : "unknown",
                  ...(input.transferred ? { transferredAt: input.endedAt.toISOString() } : {}),
                },
              }
            : {}),
          triageStatus: decision.to,
          triageNextAttemptAt: new Date(),
        })
        .where(and(eq(calls.id, callId), eq(calls.triageStatus, call.triageStatus)))
        .returning();
      if (!closed) throw new Error("Retell call disappeared during finalization");
      await enqueueCallCompleted(tx, closed);
      onTriageClose?.(call.triageStatus);
      return closed;
    });
  }

  async findById(id: string): Promise<Call | null> {
    const row = await this.db.query.calls.findFirst({ where: eq(calls.id, id) });
    return row ?? null;
  }

  async identityAvailable(
    orgId: string,
    residentId: string,
    unitId: string,
    verifiedAt?: Date,
  ): Promise<boolean> {
    return residentIdentityAvailable(this.db, orgId, residentId, unitId, verifiedAt).catch(
      () => false,
    );
  }

  async authorizeIdentity(
    orgId: string,
    residentId: string,
    unitId: string,
    verifiedAt?: Date,
    expectedStamp?: string | null,
    callId?: string,
    expectedEvidence?: string,
    expectedBoundary?: string,
  ): Promise<boolean> {
    try {
      const bound = async () => {
        if (callId === undefined) return true;
        const call = await this.findById(callId);
        if (
          !call ||
          call.orgId !== orgId ||
          call.residentId !== residentId ||
          call.unitId !== unitId ||
          !expectedEvidence ||
          call.lookupEvidence !== expectedEvidence ||
          !expectedBoundary ||
          call.historyBoundary !== expectedBoundary
        )
          return false;
        const at = verifiedLookupAt(call.lookupEvidence, { id: residentId }, { id: unitId });
        return (
          at !== undefined && verifiedAt !== undefined && at.getTime() === verifiedAt.getTime()
        );
      };
      if (!(await bound())) return false;
      if (!(await this.identityAvailable(orgId, residentId, unitId, verifiedAt))) return false;
      const [mapping] = await this.db
        .select({ id: externalIds.id })
        .from(externalIds)
        .where(
          and(
            eq(externalIds.orgId, orgId),
            eq(externalIds.entity, "resident"),
            eq(externalIds.localId, residentId),
          ),
        )
        .limit(1);
      if (!mapping) return expectedStamp == null && (await bound());
      if (
        expectedStamp !== undefined &&
        (expectedStamp === null ||
          expectedStamp !== (await residentIdentityStamp(this.db, orgId, residentId)))
      )
        return false;
      if (
        !this.verifyLive ||
        !(await this.verifyLive({ orgId, residentId, unitId }).catch(() => false))
      )
        return false;
      if (!(await this.identityAvailable(orgId, residentId, unitId, verifiedAt))) return false;
      return (
        (expectedStamp === undefined ||
          expectedStamp === (await residentIdentityStamp(this.db, orgId, residentId))) &&
        (await bound())
      );
    } catch {
      return false;
    }
  }

  async loadContext(
    callId: string,
    opts: { allowInvalidSnapshot?: boolean } = {},
  ): Promise<CallWithContext | null> {
    const call = await this.findById(callId);
    if (!call) return null;
    try {
      await this.assertSessionReady(call);
    } catch (error) {
      if (!opts.allowInvalidSnapshot || !(error instanceof InvalidSessionSnapshotError))
        throw error;
    }
    const property = await this.db.query.properties.findFirst({
      where: eq(properties.id, call.propertyId),
    });
    if (!property) return null;
    const resident = call.residentId
      ? ((await this.db.query.residents.findFirst({ where: eq(residents.id, call.residentId) })) ??
        null)
      : null;
    const unit = call.unitId
      ? ((await this.db.query.units.findFirst({ where: eq(units.id, call.unitId) })) ?? null)
      : null;
    const openWorkOrders = await this.db.query.workOrders.findMany({
      where: and(
        eq(workOrders.propertyId, call.propertyId),
        inArray(workOrders.status, ["open", "assigned", "in_progress"]),
        call.unitId
          ? or(eq(workOrders.unitId, call.unitId), isNull(workOrders.unitId))
          : call.residentId
            ? eq(workOrders.residentId, call.residentId)
            : sql`false`,
      ),
      orderBy: desc(workOrders.createdAt),
      limit: 10,
    });
    return {
      call,
      property,
      resident,
      unit,
      openWorkOrders,
      recognition: await this.storedRecognition(call),
    };
  }

  async listOpenWorkOrders(propertyId: string, unitId: string): Promise<WorkOrder[]> {
    return this.db.query.workOrders.findMany({
      where: and(
        eq(workOrders.propertyId, propertyId),
        inArray(workOrders.status, ["open", "assigned", "in_progress"]),
        or(eq(workOrders.unitId, unitId), isNull(workOrders.unitId)),
      ),
      orderBy: desc(workOrders.createdAt),
      limit: 10,
    });
  }

  async ensureIdentityEpoch(
    callId: string,
    expectedSnapshot?: string | null,
  ): Promise<IdentityEpoch> {
    return this.db.transaction(async (tx) => {
      const [call] = await tx.select().from(calls).where(eq(calls.id, callId));
      if (!call || call.identityEpoch === "") throw new Error("Identity epoch mismatch");
      await this.assertSessionReady(call, tx);
      if (expectedSnapshot !== undefined && call.sessionConfigSnapshot !== expectedSnapshot)
        throw new Error("Identity epoch mismatch");
      await tx.insert(callSessionAnchors).values({ callId }).onConflictDoNothing();
      if (call.identityEpoch !== null) return call.identityEpoch;
      const epoch = randomUUID();
      await tx.update(calls).set({ identityEpoch: epoch }).where(eq(calls.id, callId));
      return epoch;
    });
  }

  async runWithIdentityEpoch<T>(
    callId: string,
    epoch: IdentityEpoch,
    fn: () => T,
    expectedSnapshot?: string | null,
    fence?: Fence,
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      if (fence) await this.fenced(tx, fence);
      const [call] = await tx.select().from(calls).where(eq(calls.id, callId));
      if (!call) throw new Error("Identity epoch mismatch");
      await this.assertSessionReady(call, tx);
      assertIdentityEpoch(call, epoch, this.log);
      if (expectedSnapshot !== undefined && call.sessionConfigSnapshot !== expectedSnapshot)
        throw new Error("Identity epoch mismatch");
      await tx.insert(callSessionAnchors).values({ callId }).onConflictDoNothing();
      return fn();
    });
  }

  async runWithRetellEmergencyEpoch<T>(
    callId: string,
    previousEpoch: IdentityEpoch,
    fence: Fence,
    fn: (call: Call) => T,
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      if (fence.callId !== callId) throw new Error("Invalid lease");
      await this.fenced(tx, fence);
      const [call] = await tx.select().from(calls).where(eq(calls.id, callId));
      if (
        call?.provider !== "retell" ||
        call.status !== "in_progress" ||
        !call.identityEpoch ||
        call.identityEpoch === previousEpoch ||
        call.handoffReason !== "emergency" ||
        !configuredSession(call.sessionConfigSnapshot, call.propertyId) ||
        !["retell", "discard"].includes(parseHistoryBoundary(call.historyBoundary).kind)
      )
        throw new Error("Emergency recovery unavailable");
      await this.assertSessionReady(call, tx);
      return fn(call);
    });
  }

  async recordModelRequest(callId: string, row: ModelRequestRecord): Promise<void> {
    await this.db.insert(callModelRequests).values({ callId, ...row });
  }

  async appendTurn(
    callId: string,
    turn: NewTurn,
    fence?: Fence,
    epoch?: IdentityEpoch,
  ): Promise<CallTurn> {
    return this.db.transaction(async (tx) => {
      if (fence) await this.fenced(tx, fence);
      const [call] = await tx.select().from(calls).where(eq(calls.id, callId));
      if (epoch !== undefined) assertIdentityEpoch(call, epoch, this.log);
      if (
        call &&
        (call.provider === "retell" || call.channel !== "voice") &&
        call.status !== "in_progress"
      ) {
        throw new Error("Cannot append to a finalized conversation");
      }
      const [last] = await tx
        .select({ seq: callTurns.seq })
        .from(callTurns)
        .where(eq(callTurns.callId, callId))
        .orderBy(desc(callTurns.seq))
        .limit(1);
      const [row] = await tx
        .insert(callTurns)
        .values({
          callId,
          seq: (last?.seq ?? -1) + 1,
          role: turn.role,
          content: turn.content,
          lang: turn.lang ?? null,
          interrupted: turn.interrupted ?? false,
          toolName: turn.toolName ?? null,
          toolInput: turn.toolInput ?? null,
          toolOutput: turn.toolOutput ?? null,
          durationMs: turn.durationMs ?? null,
        })
        .returning();
      if (!row) throw new Error("insert returned no row");
      if (call?.channel !== "voice") {
        await tx.update(calls).set({ lastActivityAt: new Date() }).where(eq(calls.id, callId));
      }
      return row;
    });
  }

  async truncateTurn(turnId: string, spokenContent: string, epoch?: IdentityEpoch): Promise<void> {
    await this.db.transaction(async (tx) => {
      const turn = await tx.query.callTurns.findFirst({ where: eq(callTurns.id, turnId) });
      if (!turn) return;
      const [call] = await tx.select().from(calls).where(eq(calls.id, turn.callId));
      if (epoch !== undefined) assertIdentityEpoch(call, epoch, this.log);
      if (call?.provider === "retell" && call.status !== "in_progress") return;
      await tx
        .update(callTurns)
        .set({ content: spokenContent, interrupted: true })
        .where(eq(callTurns.id, turnId));
    });
  }

  async listTurns(callId: string): Promise<CallTurn[]> {
    return this.db.query.callTurns.findMany({
      where: eq(callTurns.callId, callId),
      orderBy: asc(callTurns.seq),
    });
  }

  async recordEmergencyEscalation<W, D extends { needsCallback: boolean }>(
    callId: string,
    fence: Fence | undefined,
    escalation: {
      write: (tx: Tx) => Promise<W>;
      disposition: (written: W) => D;
      log?: Logger;
    },
    epoch?: IdentityEpoch,
  ): Promise<{ written: W; disposition: D }> {
    let counted: string | null = null;
    const result = await this.db.transaction(async (tx) => {
      if (fence) await this.fenced(tx, fence);
      if (epoch !== undefined) {
        const [call] = await tx.select().from(calls).where(eq(calls.id, callId));
        assertIdentityEpoch(call, epoch, this.log);
      }
      const [before] = await tx
        .select({ reason: calls.handoffReason, pending: calls.pendingEmergencyCallback })
        .from(calls)
        .where(eq(calls.id, callId));
      const written = await escalation.write(tx);
      const [after] = await tx
        .select({ reason: calls.handoffReason, pending: calls.pendingEmergencyCallback })
        .from(calls)
        .where(eq(calls.id, callId));
      if (
        after?.reason &&
        after.reason !== before?.reason &&
        (KNOWN_HANDOFF_REASON as ReadonlySet<string>).has(after.reason)
      ) {
        counted = after.reason;
      }
      const disposition = escalation.disposition(written);
      const from = after?.pending ? "pending" : "clear";
      const event = disposition.needsCallback ? "callback_required" : "callback_not_required";
      const decision = emergencyTransition(from, event);
      if (!decision.ok) throw new Error(decision.reason.message);
      const [flagged] = await tx
        .update(calls)
        .set({ pendingEmergencyCallback: decision.to === "pending", updatedAt: new Date() })
        .where(
          and(
            eq(calls.id, callId),
            eq(calls.status, "in_progress"),
            eq(calls.pendingEmergencyCallback, after?.pending ?? false),
          ),
        )
        .returning({ id: calls.id });
      if (!flagged) throw new Error("emergency escalation did not reach the call");
      return {
        written,
        disposition,
        from: before?.pending ? "pending" : "clear",
        event,
        to: decision.to,
      };
    });
    if (counted !== null) this.metrics?.handoffs.add(1, { reason: counted as string });
    if (result.from !== result.to) {
      runAfterCommit(() =>
        escalation.log?.info(
          {
            machine: "emergency",
            id: callId,
            from: result.from,
            event: result.event,
            to: result.to,
            actor: "escalate_emergency",
          },
          "lifecycle transition",
        ),
      );
    }
    return { written: result.written, disposition: result.disposition };
  }

  countFenceRejection(): void {
    this.metrics?.leaseFenceRejected.add(1);
  }

  private async fenced(tx: Tx, fence: Fence): Promise<void> {
    await assertFence(tx, fence, () => this.countFenceRejection());
  }

  async recordHandoff(
    callId: string,
    reason: HandoffReason,
    handoffData: Record<string, unknown> | null,
    fence?: Fence,
    epoch?: IdentityEpoch,
  ): Promise<void> {
    let counted: string | null = null;
    await this.db.transaction(async (tx) => {
      if (fence) await this.fenced(tx, fence);
      if (epoch !== undefined) {
        const [call] = await tx.select().from(calls).where(eq(calls.id, callId));
        assertIdentityEpoch(call, epoch, this.log);
      }
      const [row] = await tx
        .update(calls)
        .set({ handoffReason: reason, handoffData })
        .where(
          and(
            eq(calls.id, callId),
            or(eq(calls.provider, "twilio"), eq(calls.status, "in_progress")),
            reason === "emergency"
              ? undefined
              : sql`${calls.handoffReason} is distinct from 'emergency'`,
            // The relay session hands off, then Twilio posts the same reason back to /voice/action.
            // Writing an unchanged reason again would count one handoff twice, so a repeat is a
            // no-op here and only a real change reaches the counter.
            sql`${calls.handoffReason} is distinct from ${reason}`,
          ),
        )
        .returning({ id: calls.id });
      if (row) counted = reason;
    });
    if (counted !== null) this.metrics?.handoffs.add(1, { reason: counted as string });
  }

  async setRecording(
    callId: string,
    recordingSid: string,
    recordingUrl: string | null,
  ): Promise<void> {
    await this.db.update(calls).set({ recordingSid, recordingUrl }).where(eq(calls.id, callId));
  }

  async setResident(
    callId: string,
    residentId: string | null,
    unitId: string | null,
    fence?: Fence,
  ): Promise<void> {
    await this.db.transaction((tx) =>
      this.setResidentWithin(tx, callId, residentId, unitId, fence),
    );
  }

  async setResidentWithin(
    tx: Tx,
    callId: string,
    residentId: string | null,
    unitId: string | null,
    fence?: Fence,
  ): Promise<void> {
    if (fence) await this.fenced(tx, fence);
    const updated = await tx
      .update(calls)
      .set({ residentId, unitId, lookupEvidence: null, historyBoundary: null })
      .where(
        and(
          eq(calls.id, callId),
          or(eq(calls.provider, "twilio"), eq(calls.status, "in_progress")),
        ),
      )
      .returning({ id: calls.id });
    if (!updated.length) throw new Error("Call is no longer active");
  }

  async close(
    twilioCallSid: string,
    status: CallStatus,
    durationSeconds: number | null,
    onClosed?: (tx: Tx, row: Call) => Promise<void>,
    onTriageClose?: (from: TriageStatus) => void,
  ): Promise<Call | null> {
    return this.db.transaction(async (tx) => {
      const [current] = await tx.select().from(calls).where(eq(calls.twilioCallSid, twilioCallSid));
      if (!current) return null;
      if (current.status !== "in_progress") return null;
      assertCallTransition(current.status, status);
      const decision = transition(current.triageStatus, "close");
      if (!decision.ok) throw new Error(decision.reason.message);
      const [row] = await tx
        .update(calls)
        .set({
          status,
          statedLeasingPreferences: null,
          endedAt: new Date(),
          durationSeconds,
          triageStatus: decision.to,
          triageNextAttemptAt: new Date(),
        })
        .where(and(eq(calls.id, current.id), eq(calls.triageStatus, current.triageStatus)))
        .returning();
      if (row && onClosed) await onClosed(tx, row);
      if (row) onTriageClose?.(current.triageStatus);
      return row ?? null;
    });
  }

  async findStaleInProgress(staleAfterMs: number, limit = 100): Promise<Call[]> {
    return this.db
      .select()
      .from(calls)
      .where(
        and(
          eq(calls.status, "in_progress"),
          eq(calls.provider, "twilio"),
          lt(calls.startedAt, new Date(Date.now() - staleAfterMs)),
        ),
      )
      .orderBy(asc(calls.startedAt))
      .limit(limit);
  }

  async claimForTriage(tx: Tx, onClaim?: (from: TriageStatus) => void): Promise<Call | null> {
    const [row] = await tx
      .select()
      .from(calls)
      .where(
        and(
          sql`${calls.status} <> 'in_progress'`,
          or(
            and(eq(calls.triageStatus, "pending"), isNull(calls.triageNextAttemptAt)),
            and(
              inArray(calls.triageStatus, ["pending", "failed", "running"]),
              lte(calls.triageNextAttemptAt, new Date()),
            ),
          ),
        ),
      )
      .orderBy(sql`${calls.triageNextAttemptAt} asc nulls first`)
      .limit(1);
    if (!row) return null;
    const decision = transition(
      row.triageStatus,
      row.triageStatus === "running" ? "reclaim" : "claim",
    );
    if (!decision.ok) throw new Error(decision.reason.message);
    const [updated] = await tx
      .update(calls)
      .set({
        triageStatus: decision.to,
        triageAttempts: row.triageAttempts + 1,
        triageNextAttemptAt: new Date(Date.now() + TRIAGE_LEASE_MS),
      })
      .where(and(eq(calls.id, row.id), eq(calls.triageStatus, row.triageStatus)))
      .returning();
    if (updated) onClaim?.(row.triageStatus);
    return updated ?? null;
  }

  async renewTriageLease(call: Pick<Call, "id" | "triageAttempts">): Promise<boolean> {
    const rows = await this.db
      .update(calls)
      .set({ triageNextAttemptAt: new Date(Date.now() + TRIAGE_LEASE_MS) })
      .where(
        and(
          eq(calls.id, call.id),
          eq(calls.triageStatus, "running"),
          eq(calls.triageAttempts, call.triageAttempts),
        ),
      )
      .returning({ id: calls.id });
    return rows.length > 0;
  }

  async finishTriage(
    call: Pick<Call, "id" | "triageAttempts">,
    outcome:
      | { status: "completed"; summary: string }
      | { status: "skipped"; summary: string }
      | { status: "failed"; error: string; retryAfterMs: number | null },
    db: Db | Tx = this.db,
  ): Promise<boolean> {
    const decision = transition(
      "running",
      outcome.status === "completed" ? "complete" : outcome.status === "failed" ? "fail" : "skip",
    );
    if (!decision.ok) throw new Error(decision.reason.message);
    const lease = and(
      eq(calls.id, call.id),
      eq(calls.triageStatus, "running"),
      eq(calls.triageAttempts, call.triageAttempts),
    );
    const rows = await db
      .update(calls)
      .set(
        outcome.status === "failed"
          ? {
              triageStatus: "failed",
              triageError: outcome.error,
              triageNextAttemptAt:
                outcome.retryAfterMs === null ? null : new Date(Date.now() + outcome.retryAfterMs),
            }
          : { triageStatus: outcome.status, triageError: null, summary: outcome.summary },
      )
      .where(lease)
      .returning({ id: calls.id });
    return rows.length > 0;
  }
}
