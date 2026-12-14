import { randomUUID } from "node:crypto";
import { emergencyDisposition } from "../agent/emergency.js";
import type { CallContext, VoiceAgentFactory } from "../agent/types.js";
import type { CallStore, CallWithContext } from "../calls/store.js";
import type { Db } from "../db/client.js";
import { configuredSession } from "../lines/config.js";
import type { Logger } from "../logger.js";
import { restoreCallContext, subjectSafeOrders, verifiedLookupAt } from "./context.js";
import { cutDbHistory, parseHistoryBoundary } from "./history-boundary.js";
import type { ConversationHub } from "./hub.js";
import { splitReply } from "./output.js";
import { type ChannelProfile, isTextChannel, profileFor } from "./types.js";

const LEASE_MS = 5 * 60_000;
const TEXT_APOLOGY =
  "Sorry, I am having trouble right now. Please try again in a moment, or call the office during business hours.";

type PendingTurn = { text: string; turnId: string; epoch: string };
type ActiveTurn = {
  controller: AbortController;
  promise: Promise<void>;
  pending: PendingTurn[];
};

export type TextServiceDeps = {
  db: Db;
  log: Logger;
  callStore: CallStore;
  voiceAgentFactory: VoiceAgentFactory;
  hub: ConversationHub;
  onIdentityReset?: (callId: string, epoch: string, line: string) => Promise<void>;
};

export class TextConversationService {
  private readonly active = new Map<string, ActiveTurn>();

  constructor(private readonly deps: TextServiceDeps) {}

  async enqueue(callId: string, text: string, epoch: string): Promise<void> {
    const turn = await this.deps.callStore.appendTurn(
      callId,
      { role: "caller", content: text },
      undefined,
      epoch,
    );
    const current = this.active.get(callId);
    if (current) {
      current.pending.push({ text, turnId: turn.id, epoch });
      current.controller.abort();
      return;
    }
    this.start(callId, [{ text, turnId: turn.id, epoch }]);
  }

  async waitFor(callId: string): Promise<void> {
    for (;;) {
      const current = this.active.get(callId);
      if (!current) return;
      await current.promise;
      if (this.active.get(callId) === current) return;
    }
  }

  async stop(callId: string): Promise<void> {
    const current = this.active.get(callId);
    if (!current) return;
    current.pending.length = 0;
    current.controller.abort();
    await current.promise;
  }

  private start(callId: string, turns: PendingTurn[]): void {
    const controller = new AbortController();
    const promise = this.run(callId, turns, controller)
      .catch((err: unknown) => {
        this.deps.log.error({ err, callId }, "text turn failed");
      })
      .finally(() => {
        const active = this.active.get(callId);
        if (!active || active.controller !== controller) return;
        if (active.pending.length > 0) this.start(callId, active.pending);
        else this.active.delete(callId);
      });
    this.active.set(callId, { controller, promise, pending: [] });
  }

  private async run(
    callId: string,
    turns: PendingTurn[],
    controller: AbortController,
  ): Promise<void> {
    const epoch = turns.at(-1)?.epoch;
    if (!epoch) return;
    turns = turns.filter((turn) => turn.epoch === epoch);
    const publish = (event: Parameters<ConversationHub["publish"]>[1]) =>
      this.deps.callStore.runWithIdentityEpoch(callId, epoch, () =>
        this.deps.hub.publish(callId, event),
      );
    const leaseId = randomUUID();
    const claimed = await this.deps.callStore.claimGenerationLease(callId, leaseId, LEASE_MS);
    if (!claimed) {
      await publish({
        type: "error",
        code: "busy",
        message: "The conversation is already answering another message.",
      });
      return;
    }
    let reply = "";
    let closingCommitted = false;
    let profile: ChannelProfile | undefined;
    try {
      const loaded = await this.loadContext(
        callId,
        turns.map((turn) => turn.turnId),
      );
      if (!loaded) return;
      await this.deps.callStore.runWithIdentityEpoch(callId, epoch, () => undefined);
      profile = loaded.profile;
      const { ctx } = loaded;
      ctx.identityEpoch = epoch;
      await publish({ type: "typing" });
      const agent = this.deps.voiceAgentFactory.create(ctx, this.deps.log);
      for await (const event of agent.respond(turns.map((turn) => turn.text).join("\n"), {
        signal: controller.signal,
      })) {
        if (event.type === "text") {
          reply += event.delta;
          await publish({ type: "delta", text: event.delta });
        } else if (event.type === "tool") {
          await this.deps.callStore.appendTurn(
            callId,
            {
              role: "tool",
              content:
                typeof event.output === "string" ? event.output : JSON.stringify(event.output),
              toolName: event.name,
              toolInput: event.input,
              toolOutput: { output: event.output, isError: event.isError },
              durationMs: event.durationMs ?? null,
            },
            undefined,
            epoch,
          );
        } else if (event.type === "identity_reset") {
          await this.deps.callStore.runWithIdentityEpoch(callId, event.epoch, () =>
            this.deps.hub.drop(callId),
          );
          const call = ctx.workflowSelectionEnabled
            ? await this.deps.callStore.findById(callId)
            : null;
          const emergency =
            call?.handoffReason === "emergency"
              ? emergencyDisposition(call.handoffData, null, profile.kind)
              : null;
          const line =
            emergency && !emergency.needsCallback
              ? emergency.text
              : emergency
                ? "The emergency has been logged. What callback number should the office use?"
                : "Thanks for clarifying. Could you repeat what you need help with?";
          const turn = await this.deps.callStore.appendTurn(
            callId,
            { role: "agent", content: line },
            undefined,
            event.epoch,
          );
          if (!this.deps.onIdentityReset)
            await this.deps.callStore.runWithIdentityEpoch(callId, event.epoch, () =>
              this.deps.hub.publish(callId, { type: "message", turnId: turn.id, text: line }),
            );
          await this.deps.onIdentityReset?.(callId, event.epoch, line);
          return;
        } else if (event.type === "end_call") {
          await this.deps.callStore.recordHandoff(
            callId,
            event.reason,
            event.handoffData,
            undefined,
            epoch,
          );
          if (profile.kind !== "voice" && event.reason === "emergency") {
            if (reply.trim().length > 0) {
              const preamble = await this.deps.callStore.appendTurn(
                callId,
                {
                  role: "agent",
                  content: reply,
                },
                undefined,
                epoch,
              );
              await publish({
                type: "message",
                turnId: preamble.id,
                text: reply,
              });
              reply = "";
            }
            const closing = emergencyDisposition(event.handoffData, null, profile.kind).text;
            const turn = await this.deps.callStore.appendTurn(
              callId,
              {
                role: "agent",
                content: closing,
              },
              undefined,
              epoch,
            );
            await publish({ type: "message", turnId: turn.id, text: closing });
            closingCommitted = true;
          }
        }
      }
      if (controller.signal.aborted && profile) {
        await this.recordInterrupted(callId, profile, reply, epoch);
        return;
      }
      if (closingCommitted || reply.trim().length === 0) return;
      const turn = await this.deps.callStore.appendTurn(
        callId,
        { role: "agent", content: reply },
        undefined,
        epoch,
      );
      await publish({ type: "message", turnId: turn.id, text: reply });
    } catch (err) {
      if (controller.signal.aborted) {
        if (profile)
          await this.recordInterrupted(callId, profile, reply, epoch).catch(() => undefined);
        return;
      }
      if (err instanceof Error && err.message === "Identity epoch mismatch") {
        this.deps.log.warn({ callId }, "stale identity epoch rejected");
        return;
      }
      this.deps.log.error({ err, callId }, "text generation failed");
      await publish({
        type: "error",
        code: "agent_error",
        message: TEXT_APOLOGY,
      });
      const turn = await this.deps.callStore.appendTurn(
        callId,
        {
          role: "agent",
          content: TEXT_APOLOGY,
        },
        undefined,
        epoch,
      );
      await publish({ type: "message", turnId: turn.id, text: TEXT_APOLOGY });
    } finally {
      await this.deps.callStore.releaseGenerationLease(callId, leaseId).catch(() => undefined);
      await this.deps.callStore.touchTextCall(callId).catch(() => undefined);
    }
  }

  private async recordInterrupted(
    callId: string,
    profile: ChannelProfile,
    reply: string,
    epoch: string,
  ): Promise<void> {
    await this.deps.callStore.runWithIdentityEpoch(callId, epoch, () =>
      this.deps.hub.publish(callId, { type: "interrupted" }),
    );
    if (profile.kind === "web_chat" && reply.trim().length > 0) {
      await this.deps.callStore.appendTurn(
        callId,
        {
          role: "agent",
          content: reply,
          interrupted: true,
        },
        undefined,
        epoch,
      );
    }
  }

  private async loadContext(
    callId: string,
    currentTurnIds: string[],
  ): Promise<{ ctx: CallContext; profile: ChannelProfile } | null> {
    const loaded: CallWithContext | null = await this.deps.callStore.loadContext(callId);
    if (!loaded || !isTextChannel(loaded.call.channel)) return null;
    const configured = configuredSession(loaded.call.sessionConfigSnapshot, loaded.call.propertyId);
    const turns = await this.deps.callStore.listTurns(callId);
    const currentIds = new Set(currentTurnIds);
    const priorTurns = turns.filter((turn) => !currentIds.has(turn.id));
    const toolTurns = turns.filter((turn) => turn.role === "tool");
    const boundary = parseHistoryBoundary(loaded.call.historyBoundary);
    const verifiedAt =
      boundary.kind === "db"
        ? verifiedLookupAt(loaded.call.lookupEvidence, loaded.resident, loaded.unit)
        : undefined;
    const profile = profileFor(loaded.call.channel);
    const restored = restoreCallContext({
      resident: loaded.resident,
      unit: loaded.unit,
      pendingEmergencyCallback: loaded.call.pendingEmergencyCallback,
      lookupEvidence: loaded.call.lookupEvidence,
    });
    const invalidated =
      !verifiedAt ||
      !loaded.resident ||
      !loaded.unit ||
      !(await this.deps.callStore.authorizeIdentity(
        loaded.call.orgId,
        loaded.resident.id,
        loaded.unit.id,
        verifiedAt,
        loaded.call.pmsIdentityStamp,
        loaded.call.id,
        loaded.call.lookupEvidence ?? undefined,
        loaded.call.historyBoundary ?? undefined,
      ));
    const historySafe = !invalidated || (boundary.kind === "fresh" && !loaded.call.lookupEvidence);
    const safeTurns = !configured && historySafe ? cutDbHistory(boundary, priorTurns) : [];
    const safeToolTurns = !configured && historySafe ? cutDbHistory(boundary, toolTurns) : [];
    return {
      profile,
      ctx: {
        callId: loaded.call.id,
        workflowSelectionEnabled: configured,
        legacySessionValidated: !configured,
        provider: loaded.call.provider,
        providerCallId: loaded.call.providerCallId,
        channel: loaded.call.channel,
        profile,
        orgId: loaded.call.orgId,
        property: { ...loaded.property, emergencyContactPhone: null },
        resident: invalidated ? null : loaded.resident,
        unit: invalidated ? null : loaded.unit,
        openWorkOrders:
          configured || invalidated || !loaded.resident || !loaded.unit
            ? []
            : subjectSafeOrders(
                loaded.openWorkOrders,
                loaded.call.id,
                loaded.resident.id,
                loaded.unit.id,
              ),
        recognition: configured
          ? { tier: "anonymous", reason: "disabled" }
          : invalidated && !historySafe
            ? { tier: "anonymous", reason: "stale" }
            : loaded.recognition,
        ...restored,
        ...(invalidated && restored.pendingEmergencyCallback
          ? {
              emergencyCallbackContextSanitized: true,
            }
          : {}),
        callerVerified: invalidated ? false : restored.callerVerified,
        ...(!invalidated && verifiedAt
          ? {
              verifiedAt,
              lookupEvidence: loaded.call.lookupEvidence ?? undefined,
              historyBoundary: loaded.call.historyBoundary ?? undefined,
            }
          : {}),
        pmsIdentityStamp: invalidated ? null : loaded.call.pmsIdentityStamp,
        priorTurns: safeTurns,
        priorToolTurns: safeToolTurns,
        fromNumber: loaded.call.fromNumber,
        startedAt: loaded.call.startedAt,
        toolPolicy: "single_call_work_order",
      },
    };
  }
}

export function replyChunks(text: string, profile: ChannelProfile): string[] {
  return splitReply(text, profile);
}
