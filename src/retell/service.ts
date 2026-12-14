import { and, eq, lt } from "drizzle-orm";
import { FIRE_SAFETY_NOTICE } from "../agent/speech.js";
import type { Fence } from "../calls/fence.js";
import type { Config } from "../config.js";
import { calls, properties, type TriageStatus } from "../db/schema.js";
import type { Deps } from "../deps.js";
import { ApiError } from "../http/errors.js";
import {
  InvalidSessionSnapshotError,
  type LineSnapshot,
  loadLineSnapshot,
  resolveLineSnapshot,
} from "../lines/config.js";
import { countCallEnded } from "../metrics.js";
import { logTriageTransition } from "../triage/transition-log.js";
import { bindingLine } from "./bindings.js";
import type { RetellApi, RetellCall } from "./client.js";
import { spokenTurns, writtenTranscript } from "./protocol.js";
import { openingGreeting } from "./session.js";

export type RetellBinding = Config["RETELL_BINDINGS"][number];

export class RetellCalls {
  constructor(
    private readonly deps: Deps,
    private readonly api: RetellApi,
  ) {}

  resolve(
    callId: string,
  ): Promise<Awaited<ReturnType<RetellCalls["resolveInternal"]>> & { binding: RetellBinding }>;
  resolve(
    callId: string,
    options: { allowUnboundTerminal: true },
  ): ReturnType<RetellCalls["resolveInternal"]>;
  resolve(callId: string, options?: { allowUnboundTerminal?: boolean }) {
    return this.resolveInternal(callId, options);
  }

  private async resolveInternal(callId: string, options?: { allowUnboundTerminal?: boolean }) {
    const remote = await this.api.getCall(callId);
    if (
      remote.call_id !== callId ||
      remote.call_type !== "phone_call" ||
      remote.direction !== "inbound"
    ) {
      throw new ApiError(403, "retell_binding", "Call is not an authorized inbound phone call");
    }
    const binding = this.deps.config.RETELL_BINDINGS.find(
      (b) => b.agentId === remote.agent_id && b.phoneNumber === remote.to_number,
    );
    if (!binding) {
      if (options?.allowUnboundTerminal && isTerminal(remote)) {
        const existing = await this.deps.callStore.findByProviderId("retell", callId);
        if (existing) {
          if (existing.fromNumber !== remote.from_number || existing.toNumber !== remote.to_number)
            throw new Error("Retell call identity does not match existing binding");
          return {
            call: {
              ...existing,
              inserted: false,
              recognition: { tier: "anonymous" as const, reason: "not_recognized" as const },
            },
            remote,
            binding: undefined,
          };
        }
      }
      throw new ApiError(403, "retell_binding", "Call has no configured binding");
    }
    const property = await this.deps.db.query.properties.findFirst({
      where: eq(properties.id, binding.propertyId),
    });
    if (!property) throw new ApiError(403, "retell_binding", "Call property is unavailable");
    const existing = await this.deps.callStore.findByProviderId("retell", callId);
    if (existing) {
      if (
        existing.orgId !== property.orgId ||
        existing.propertyId !== property.id ||
        existing.fromNumber !== remote.from_number ||
        existing.toNumber !== remote.to_number
      )
        throw new Error("Retell call identity does not match existing binding");
      if (isTerminal(remote)) {
        return {
          call: {
            ...existing,
            inserted: false,
            recognition: { tier: "anonymous" as const, reason: "not_recognized" as const },
          },
          remote,
          binding,
        };
      }
    }
    let existingSnapshot: LineSnapshot | undefined;
    if (existing) {
      try {
        existingSnapshot = loadLineSnapshot(existing.sessionConfigSnapshot, existing.propertyId);
      } catch (err) {
        if (!(err instanceof InvalidSessionSnapshotError)) throw err;
      }
    }
    const line =
      existingSnapshot?.kind === "legacy" || (existing && !existingSnapshot)
        ? {
            state: "maintenance" as const,
            snapshot: existingSnapshot ?? resolveLineSnapshot(undefined, property.id),
          }
        : await bindingLine(this.deps.db, binding);
    const call = await this.deps.callStore.createRetellInbound({
      orgId: property.orgId,
      propertyId: property.id,
      providerCallId: callId,
      fromNumber: remote.from_number,
      toNumber: remote.to_number,
      startedAt: new Date(remote.start_timestamp ?? Date.now()),
      lineSnapshot:
        existingSnapshot ?? line.snapshot ?? resolveLineSnapshot(undefined, property.id),
      ...(!line.snapshot && {
        onInserted: () =>
          this.deps.log.error(
            { phoneNumber: binding.phoneNumber, state: line.state },
            "Retell line unavailable, using Maintenance default",
          ),
      }),
    });
    if (existing && call.sessionConfigSnapshot !== existing.sessionConfigSnapshot) {
      throw new Error("Session configuration changed");
    }
    return { call, remote, binding };
  }

  async finalize(
    resolved: Awaited<ReturnType<RetellCalls["resolve"]>>,
    fence?: Fence,
  ): Promise<boolean> {
    const { call, remote } = resolved;
    if (call.status !== "in_progress") return true;
    if (!isTerminal(remote)) return false;
    let validSnapshot = true;
    try {
      loadLineSnapshot(call.sessionConfigSnapshot, call.propertyId);
    } catch (err) {
      if (!(err instanceof InvalidSessionSnapshotError)) throw err;
      validSnapshot = false;
    }
    if (
      remote.end_timestamp === undefined ||
      (validSnapshot &&
        remote.transcript_object === undefined &&
        remote.call_status !== "not_connected")
    ) {
      throw new Error("Retell final transcript is not available");
    }
    const notice = await this.deps.callStore.fireSafetyNotice(call.id).catch(() => null);
    const spoken = writtenTranscript(remote.transcript_object ?? [], [
      FIRE_SAFETY_NOTICE,
      ...(notice ? [notice] : []),
      ...(validSnapshot ? [await openingGreeting(this.deps.db, call)] : []),
    ]);
    let triageFrom: TriageStatus | undefined;
    const closed = await this.deps.callStore.finalizeRetellCall(
      call.id,
      {
        status: remote.call_status === "ended" ? "completed" : "failed",
        endedAt: new Date(remote.end_timestamp),
        durationSeconds:
          remote.duration_ms === undefined ? null : Math.round(remote.duration_ms / 1000),
        transferred: remote.disconnection_reason === "call_transfer",
        turns: spokenTurns(spoken),
      },
      fence,
      (from) => {
        triageFrom = from;
      },
    );
    if (closed && triageFrom)
      logTriageTransition(
        this.deps.log,
        closed.id,
        triageFrom,
        "close",
        "pending",
        "retell-finalizer",
      );
    if (closed) countCallEnded(this.deps.metrics, closed);
    return true;
  }

  async pendingCallIds(): Promise<string[]> {
    const rows = await this.deps.db
      .select({ id: calls.providerCallId })
      .from(calls)
      .where(
        and(
          eq(calls.provider, "retell"),
          eq(calls.status, "in_progress"),
          lt(calls.updatedAt, new Date(Date.now() - this.deps.config.RETELL_RECONCILE_AFTER_MS)),
        ),
      )
      .orderBy(calls.updatedAt)
      .limit(20);
    return rows.map((row) => row.id);
  }

  async deferReconciliation(callId: string): Promise<void> {
    await this.deps.db
      .update(calls)
      .set({ updatedAt: new Date() })
      .where(
        and(
          eq(calls.provider, "retell"),
          eq(calls.providerCallId, callId),
          eq(calls.status, "in_progress"),
        ),
      );
  }
}

export function isTerminal(call: RetellCall): boolean {
  return (
    call.call_status === "ended" ||
    call.call_status === "error" ||
    call.call_status === "not_connected"
  );
}
