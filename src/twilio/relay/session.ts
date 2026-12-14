import type { Span } from "@opentelemetry/api";
import { emergencyDisposition } from "../../agent/emergency.js";
import { llmTurnErrorKind } from "../../agent/errors.js";
import { ModelRequestLedger } from "../../agent/physical-call.js";
import {
  FIRST_HOLD_PHRASE_MS,
  HOLD_PHRASES,
  QUIET_CLOSING_TOOLS,
  SECOND_HOLD_PHRASE_MS,
  SERVER_ACKNOWLEDGEMENTS,
  speakable,
} from "../../agent/speech.js";
import type {
  AgentEndCallEvent,
  AgentToolEvent,
  VoiceAgent,
  VoiceAgentFactory,
} from "../../agent/types.js";
import type { CallStore } from "../../calls/store.js";
import { subjectSafeOrders, verifiedLookupAt } from "../../channels/context.js";
import { cutDbHistory, parseHistoryBoundary } from "../../channels/history-boundary.js";
import { profileFor } from "../../channels/types.js";
import type { CallTurn } from "../../db/schema.js";
import { configuredSession } from "../../lines/config.js";
import type { Logger } from "../../logger.js";
import type { Metrics } from "../../metrics.js";
import { startSpan, whileSpanCurrent, withSpan } from "../../telemetry/trace.js";
import { dtmfTurnContent } from "../../triage/transcript.js";
import {
  type DtmfMessage,
  type InterruptMessage,
  type OutboundMessage,
  type PromptMessage,
  parseInbound,
  type SetupMessage,
} from "./protocol.js";
import { SentenceSplitter } from "./sentence-splitter.js";
import { verifyRelayToken } from "./token.js";

export type RelaySocket = { send(msg: OutboundMessage): void; close(): void };

export type RelayCallStore = Pick<
  CallStore,
  | "loadContext"
  | "listTurns"
  | "appendTurn"
  | "truncateTurn"
  | "recordHandoff"
  | "authorizeIdentity"
  | "ensureIdentityEpoch"
  | "runWithIdentityEpoch"
  | "recordModelRequest"
>;

export type RelaySessionDeps = {
  socket: RelaySocket;
  agentFactory: VoiceAgentFactory;
  callStore: RelayCallStore;
  log: Logger;
  metrics: Metrics;
  model: string;
  relayTokenSecret: string;
  onSetup?: (callSid: string) => void | Promise<void>;
  firstHoldPhraseMs?: number;
  secondHoldPhraseMs?: number;
};

export const APOLOGY_TEXT =
  "I am having trouble right now. Someone from the office will call you back.";

type Turn = {
  controller: AbortController;
  spoken: string;
  filler: string;
  row: Promise<CallTurn | null> | null;
  done: Promise<void>;
  finish: () => void;
};

type LastAgentTurn = { id: string; content: string; filler: string };

export class RelaySession {
  private readonly socket: RelaySocket;
  private readonly agentFactory: VoiceAgentFactory;
  private readonly callStore: RelayCallStore;
  private readonly metrics: Metrics;
  private readonly model: string;
  private readonly relayTokenSecret: string;
  private readonly onSetup: ((callSid: string) => void | Promise<void>) | undefined;
  private readonly firstHoldPhraseMs: number;
  private readonly secondHoldPhraseMs: number;
  private log: Logger;

  private boundCallId: string | null = null;
  private identityEpoch: string | null = null;
  private configuredWorkflow = false;
  private epochMonitor: ReturnType<typeof setInterval> | null = null;
  private callSid: string | null = null;
  private agent: VoiceAgent | null = null;
  private setup: Promise<void> | null = null;
  private ended = false;
  private socketClosed = false;
  private turn: Turn | null = null;
  private readonly ledger = new ModelRequestLedger((row) => {
    const callId = this.boundCallId;
    if (!callId) return;
    void Promise.resolve()
      .then(() => this.callStore.recordModelRequest(callId, row))
      .catch((err: unknown) => this.log.warn({ err }, "model request record failed"));
  });
  private lastAgentTurn: LastAgentTurn | null = null;
  private malformedFrames = 0;
  private conversation: Span | null = null;
  private turns = 0;

  constructor(deps: RelaySessionDeps) {
    this.socket = deps.socket;
    this.agentFactory = deps.agentFactory;
    this.callStore = deps.callStore;
    this.metrics = deps.metrics;
    this.model = deps.model;
    this.relayTokenSecret = deps.relayTokenSecret;
    this.onSetup = deps.onSetup;
    this.firstHoldPhraseMs = deps.firstHoldPhraseMs ?? FIRST_HOLD_PHRASE_MS;
    this.secondHoldPhraseMs = deps.secondHoldPhraseMs ?? SECOND_HOLD_PHRASE_MS;
    this.log = deps.log;
  }

  get callId(): string | null {
    return this.boundCallId;
  }

  async handleMessage(raw: string): Promise<void> {
    const msg = parseInbound(raw);
    if (!msg) {
      this.malformedFrames += 1;
      this.log.warn({ malformedFrames: this.malformedFrames }, "unparseable relay frame");
      return;
    }
    if (this.ended) {
      this.log.debug({ type: msg.type }, "frame after relay end ignored");
      return;
    }
    switch (msg.type) {
      case "setup":
        if (this.setup) {
          this.close();
          return;
        }
        this.setup = this.handleSetup(msg);
        return this.setup;
      case "prompt":
        return this.handlePrompt(msg);
      case "interrupt":
        return this.handleInterrupt(msg);
      case "dtmf":
        return this.handleDtmf(msg);
      case "error":
        this.log.warn("relay error from twilio");
        return;
      case "info":
        this.log.debug("relay info");
        return;
    }
  }

  async handleClose(): Promise<void> {
    this.socketClosed = true;
    if (this.epochMonitor) clearInterval(this.epochMonitor);
    this.epochMonitor = null;
    const turn = this.turn;
    if (turn) {
      turn.controller.abort();
      await turn.done;
    }
    this.conversation?.end();
    this.conversation = null;
    this.log.info(
      { malformedFrames: this.malformedFrames, ended: this.ended },
      "relay socket closed",
    );
  }

  private async bound(): Promise<void> {
    if (this.setup) await this.setup.catch(() => undefined);
  }

  private async handleSetup(msg: SetupMessage): Promise<void> {
    this.log = this.log.child({ callSid: msg.callSid, sessionId: msg.sessionId });
    const callId = msg.customParameters.callId;
    const tokenValid =
      callId !== undefined &&
      verifyRelayToken(this.relayTokenSecret, callId, msg.callSid, msg.customParameters.token);
    let ctx: Awaited<ReturnType<RelayCallStore["loadContext"]>>;
    try {
      ctx = tokenValid ? await this.callStore.loadContext(callId) : null;
    } catch {
      this.log.warn({ callId }, "relay setup failed to load session context");
      this.close();
      return;
    }
    if (!ctx || ctx.call.twilioCallSid !== msg.callSid || ctx.call.status !== "in_progress") {
      this.log.warn(
        {
          callId: callId ?? null,
          tokenValid,
          found: ctx !== null,
          callStatus: ctx?.call.status ?? null,
          sidMatches: ctx?.call.twilioCallSid === msg.callSid,
        },
        "relay setup for unknown call",
      );
      this.close();
      return;
    }
    if (configuredSession(ctx.call.sessionConfigSnapshot, ctx.call.propertyId)) {
      this.close();
      return;
    }
    this.boundCallId = ctx.call.id;
    try {
      this.identityEpoch = await this.callStore.ensureIdentityEpoch(
        ctx.call.id,
        ctx.call.sessionConfigSnapshot,
      );
      ctx = await this.callStore.loadContext(ctx.call.id);
      if (!ctx || ctx.call.twilioCallSid !== msg.callSid || ctx.call.status !== "in_progress") {
        this.close();
        return;
      }
      if (configuredSession(ctx.call.sessionConfigSnapshot, ctx.call.propertyId)) {
        this.close();
        return;
      }
    } catch {
      this.close();
      return;
    }
    if (this.ended || this.socketClosed) return;
    this.callSid = msg.callSid;
    this.epochMonitor = setInterval(() => void this.checkEpoch(), 1_000);
    this.epochMonitor.unref();
    this.log = this.log.child({ callId: ctx.call.id });
    this.conversation = startSpan("conversation", {
      channel: "voice",
      provider: "twilio",
      direction: "inbound",
    });
    const emergency =
      ctx.call.handoffReason === "emergency"
        ? emergencyDisposition(ctx.call.handoffData, ctx.property.emergencyContactPhone)
        : null;
    if (emergency && !emergency.needsCallback) {
      await this.end("emergency", ctx.call.handoffData ?? {});
      return;
    }
    const priorTurns = await this.callStore.listTurns(ctx.call.id);
    const configured = configuredSession(ctx.call.sessionConfigSnapshot, ctx.call.propertyId);
    this.configuredWorkflow = configured;
    const toolTurns = priorTurns.filter((turn) => turn.role === "tool");
    const boundary = parseHistoryBoundary(ctx.call.historyBoundary);
    const verifiedAt =
      boundary.kind === "db"
        ? verifiedLookupAt(ctx.call.lookupEvidence, ctx.resident, ctx.unit)
        : undefined;
    const verified = Boolean(
      verifiedAt &&
        ctx.resident &&
        ctx.unit &&
        (await this.callStore.authorizeIdentity(
          ctx.call.orgId,
          ctx.resident.id,
          ctx.unit.id,
          verifiedAt,
          ctx.call.pmsIdentityStamp,
          ctx.call.id,
          ctx.call.lookupEvidence ?? undefined,
          ctx.call.historyBoundary ?? undefined,
        )),
    );
    const sanitized = !verified;
    const historySafe = verified || (boundary.kind === "fresh" && !ctx.call.lookupEvidence);
    const safeTurns = !configured && historySafe ? cutDbHistory(boundary, priorTurns) : [];
    const safeToolTurns = !configured && historySafe ? cutDbHistory(boundary, toolTurns) : [];
    try {
      await this.callStore.runWithIdentityEpoch(ctx.call.id, this.identityEpoch, () => undefined);
    } catch {
      this.close();
      return;
    }
    this.agent = this.agentFactory.create(
      {
        callId: ctx.call.id,
        workflowSelectionEnabled: configured,
        legacySessionValidated: !configured,
        identityEpoch: this.identityEpoch,
        callSid: msg.callSid,
        channel: "voice",
        profile: profileFor("voice"),
        orgId: ctx.call.orgId,
        property: ctx.property,
        resident: sanitized ? null : ctx.resident,
        unit: sanitized ? null : ctx.unit,
        openWorkOrders:
          configured || sanitized || !ctx.resident || !ctx.unit
            ? []
            : subjectSafeOrders(ctx.openWorkOrders, ctx.call.id, ctx.resident.id, ctx.unit.id),
        recognition: configured
          ? { tier: "anonymous", reason: "disabled" }
          : sanitized && !historySafe
            ? { tier: "anonymous", reason: "stale" }
            : ctx.recognition,
        callerVerified: verified,
        ...(verified && verifiedAt
          ? {
              verifiedAt,
              lookupEvidence: ctx.call.lookupEvidence ?? undefined,
              historyBoundary: ctx.call.historyBoundary ?? undefined,
              pmsIdentityStamp: ctx.call.pmsIdentityStamp,
            }
          : {}),
        pendingEmergencyCallback: emergency?.needsCallback ?? false,
        ...(sanitized && emergency?.needsCallback
          ? {
              emergencyCallbackContextSanitized: true,
            }
          : {}),
        priorTurns: safeTurns,
        priorToolTurns: safeToolTurns,
        fromNumber: ctx.call.fromNumber,
        startedAt: ctx.call.startedAt,
      },
      this.log,
    );
    this.log.info(
      {
        connectionType: msg.connectionType ?? "initial",
        reconnectAttempt: msg.reconnectAttempt ?? 0,
        priorTurns: priorTurns.length,
      },
      "relay session bound",
    );
    if (this.onSetup) {
      try {
        await this.onSetup(msg.callSid);
      } catch {
        this.log.error("onSetup failed");
      }
    }
  }

  private async handlePrompt(msg: PromptMessage): Promise<void> {
    if (!msg.last) return;
    await this.bound();
    const agent = this.agent;
    const callId = this.boundCallId;
    if (!agent || !callId) {
      this.log.warn("prompt before setup ignored");
      return;
    }
    const previous = this.turn;
    const turn = this.openTurn();
    try {
      if (previous) {
        this.log.info("new prompt while a turn is in flight; aborting it");
        previous.controller.abort();
        await previous.done;
      }
      await this.persist("caller turn", () =>
        this.callStore.appendTurn(
          callId,
          {
            role: "caller",
            content: msg.voicePrompt,
            lang: msg.lang ?? null,
          },
          undefined,
          this.identityEpoch ?? undefined,
        ),
      );
      if (turn.controller.signal.aborted) {
        this.log.info("prompt superseded before its turn started");
        return;
      }
      if (this.ended) return;
      this.turns += 1;
      const turnSpan = startSpan("agent.turn", { channel: "voice", "turn.index": this.turns });
      const conversation = this.conversation;
      await (conversation
        ? whileSpanCurrent(conversation, () =>
            withSpan(turnSpan, () => this.runTurn(agent, callId, turn, msg.voicePrompt, msg.lang)),
          )
        : withSpan(turnSpan, () => this.runTurn(agent, callId, turn, msg.voicePrompt, msg.lang)));
    } finally {
      if (this.turn === turn) this.turn = null;
      turn.finish();
    }
  }

  private openTurn(): Turn {
    let finish: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const turn: Turn = {
      controller: new AbortController(),
      spoken: "",
      filler: "",
      row: null,
      done,
      finish,
    };
    this.turn = turn;
    this.lastAgentTurn = null;
    return turn;
  }

  private async runTurn(
    agent: VoiceAgent,
    callId: string,
    turn: Turn,
    callerText: string,
    lang: string | undefined,
  ): Promise<void> {
    const { signal } = turn.controller;
    const splitter = new SentenceSplitter();
    const startedAt = performance.now();
    let firstTokenSeen = false;
    let endCall: AgentEndCallEvent | null = null;

    const sendText = async (token: string): Promise<void> => {
      if (await this.publish({ type: "text", token, last: false })) turn.spoken += token;
    };
    let holdPhrases = 0;
    let turnOver = false;
    let toolStartSeen = false;
    let closing = false;
    let holdTimer: ReturnType<typeof setTimeout> | undefined;
    let fillerPending: Promise<void> = Promise.resolve();
    const queue = (say: () => Promise<void>) => {
      fillerPending = fillerPending.then(say);
    };
    const sayHoldPhrase = async (): Promise<void> => {
      const kind = HOLD_PHRASES[holdPhrases];
      if (turnOver || closing || firstTokenSeen || signal.aborted || !kind) return;
      holdPhrases += 1;
      const text = `${SERVER_ACKNOWLEDGEMENTS[kind]} `;
      this.log.info(
        { kind, atMs: Math.round(performance.now() - startedAt) },
        "sending hold phrase",
      );
      turn.filler += text;
      await sendText(text);
      if (!turnOver && holdPhrases < HOLD_PHRASES.length)
        holdTimer = setTimeout(() => queue(sayHoldPhrase), this.secondHoldPhraseMs);
    };
    holdTimer = setTimeout(() => queue(sayHoldPhrase), this.firstHoldPhraseMs);
    const stopFillers = () => {
      turnOver = true;
      clearTimeout(holdTimer);
    };

    try {
      for await (const ev of agent.respond(
        callerText,
        lang === undefined
          ? {
              signal,
              toolEvents: true,
              clock: { receivedAt: startedAt, log: this.log, ledger: this.ledger },
            }
          : {
              signal,
              lang,
              toolEvents: true,
              clock: { receivedAt: startedAt, log: this.log, ledger: this.ledger },
            },
      )) {
        if (this.ended) break;
        switch (ev.type) {
          case "text": {
            if (signal.aborted) break;
            if (!firstTokenSeen) {
              firstTokenSeen = true;
              this.metrics.llmFirstTokenSeconds.record((performance.now() - startedAt) / 1000, {
                model: this.model,
              });
            }
            await fillerPending;
            for (const piece of splitter.push(ev.delta)) await sendText(piece);
            break;
          }
          case "tool_start": {
            if (toolStartSeen) break;
            toolStartSeen = true;
            if (QUIET_CLOSING_TOOLS.has(ev.names[0] ?? "")) {
              closing = true;
              clearTimeout(holdTimer);
            }
            break;
          }
          case "tool": {
            this.log.info({ tool: ev.name, isError: ev.isError }, "tool call");
            await this.persist("tool turn", () =>
              this.callStore.appendTurn(
                callId,
                {
                  role: "tool",
                  content: summarizeTool(ev),
                  toolName: ev.name,
                  toolInput: ev.input,
                  toolOutput: ev.output,
                  durationMs: ev.durationMs ?? null,
                },
                undefined,
                this.identityEpoch ?? undefined,
              ),
            );
            break;
          }
          case "identity_reset": {
            stopFillers();
            await fillerPending;
            if (this.configuredWorkflow) {
              const current = await this.callStore.loadContext(callId);
              if (current?.call.handoffReason === "emergency") {
                this.identityEpoch = ev.epoch;
                const emergency = emergencyDisposition(
                  current.call.handoffData,
                  current.property.emergencyContactPhone,
                );
                if (!emergency.needsCallback) {
                  await this.end("emergency", current.call.handoffData ?? {});
                } else {
                  await this.publish(
                    {
                      type: "text",
                      token:
                        "The emergency has been logged. What callback number should the office use?",
                      last: false,
                    },
                    ev.epoch,
                  );
                  await this.publish({ type: "text", token: "", last: true }, ev.epoch);
                }
                return;
              }
              if (ev.workflow) {
                this.identityEpoch = ev.epoch;
                await this.publish(
                  { type: "text", token: "What would you like help with?", last: false },
                  ev.epoch,
                );
                await this.publish({ type: "text", token: "", last: true }, ev.epoch);
                return;
              }
            }
            await this.publish(
              {
                type: "text",
                token: "Thanks for clarifying. Could you repeat what you need help with?",
                last: false,
              },
              ev.epoch,
            );
            await this.publish({ type: "text", token: "", last: true }, ev.epoch);
            this.close();
            return;
          }
          case "end_call":
            endCall = ev;
            break;
        }
      }
      stopFillers();
      await fillerPending;
      if (this.ended) return;
      if (signal.aborted) {
        await this.finishAborted(turn, callId, lang);
      } else {
        const rest = splitter.flush();
        if (rest !== null && rest.trim().length > 0) await sendText(rest);
        await this.publish({ type: "text", token: "", last: true });
        await this.persistAgentTurn(turn, callId, lang, false);
      }
      if (endCall) await this.endFromAgent(callId, endCall);
    } catch (err) {
      stopFillers();
      await fillerPending.catch(() => undefined);
      if (this.ended) return;
      if (!(await this.checkEpoch())) return;
      if (signal.aborted) {
        await this.finishAborted(turn, callId, lang);
        if (endCall) await this.endFromAgent(callId, endCall);
        return;
      }
      const kind = llmTurnErrorKind(err);
      this.log.error({ kind, spokenChars: turn.spoken.length }, "agent turn failed");
      this.metrics.llmTurnErrors.add(1, { kind });
      await sendText(
        turn.spoken.length > 0 && !/\s$/.test(turn.spoken) ? ` ${APOLOGY_TEXT}` : APOLOGY_TEXT,
      );
      await this.publish({ type: "text", token: "", last: true });
      if (this.ended) return;
      await this.persistAgentTurn(turn, callId, lang, false);
      const handoffData = { detail: err instanceof Error ? err.message : String(err) };
      await this.end("agent_error", handoffData);
      await this.persist("handoff", () =>
        this.callStore.recordHandoff(
          callId,
          "agent_error",
          handoffData,
          undefined,
          this.identityEpoch ?? undefined,
        ),
      );
    } finally {
      stopFillers();
    }
  }

  private async endFromAgent(callId: string, ev: AgentEndCallEvent): Promise<void> {
    this.log.info({ reason: ev.reason }, "agent ended the call");
    await this.end(ev.reason, ev.handoffData);
    await this.persist("handoff", () =>
      this.callStore.recordHandoff(
        callId,
        ev.reason,
        ev.handoffData,
        undefined,
        this.identityEpoch ?? undefined,
      ),
    );
  }

  /** Twilio already stopped playback; send nothing more, keep what was produced. */
  private async finishAborted(turn: Turn, callId: string, lang: string | undefined): Promise<void> {
    this.log.info({ spokenChars: turn.spoken.length }, "agent turn aborted");
    await this.persistAgentTurn(turn, callId, lang, true);
  }

  private async persistAgentTurn(
    turn: Turn,
    callId: string,
    lang: string | undefined,
    interrupted: boolean,
  ): Promise<void> {
    if (turn.row || turn.spoken.length === 0) return;
    turn.row = this.persist("agent turn", () =>
      this.callStore.appendTurn(
        callId,
        {
          role: "agent",
          content: turn.spoken,
          lang: lang ?? null,
          interrupted,
        },
        undefined,
        this.identityEpoch ?? undefined,
      ),
    );
    const row = await turn.row;
    if (row && !interrupted) {
      this.lastAgentTurn = { id: row.id, content: row.content, filler: turn.filler };
    }
  }

  private async handleInterrupt(msg: InterruptMessage): Promise<void> {
    await this.bound();
    const agent = this.agent;
    const callId = this.boundCallId;
    if (!agent || !callId) {
      this.log.warn("interrupt before setup ignored");
      return;
    }
    if (!(await this.checkEpoch())) return;
    const turn = this.turn;
    const spoken = msg.utteranceUntilInterrupt;
    if (turn) {
      turn.controller.abort();
      const heard = spoken.length > 0 ? spoken : turn.spoken;
      this.log.info(
        { heardChars: heard.length, streamedChars: turn.spoken.length },
        "caller interrupted in-flight turn",
      );
      agent.interrupted(withoutFiller(heard, turn.filler));
      if (!turn.row) {
        if (heard.length === 0) return;
        turn.row = this.persist("interrupted agent turn", () =>
          this.callStore.appendTurn(
            callId,
            { role: "agent", content: heard, interrupted: true },
            undefined,
            this.identityEpoch ?? undefined,
          ),
        );
        await turn.row;
        return;
      }
      const row = await turn.row;
      if (!row) return;
      this.lastAgentTurn = null;
      await this.persist("truncate agent turn", () =>
        this.callStore.truncateTurn(row.id, heard, this.identityEpoch ?? undefined),
      );
      return;
    }
    const last = this.lastAgentTurn;
    if (!last) {
      this.log.info({ heardChars: spoken.length }, "interrupt with no agent turn to truncate");
      agent.interrupted(spoken);
      return;
    }
    const heard = spoken.length > 0 ? spoken : last.content;
    this.log.info(
      { turnId: last.id, heardChars: heard.length },
      "caller interrupted finished turn",
    );
    agent.interrupted(withoutFiller(heard, last.filler));
    this.lastAgentTurn = null;
    await this.persist("truncate agent turn", () =>
      this.callStore.truncateTurn(last.id, heard, this.identityEpoch ?? undefined),
    );
  }

  private async handleDtmf(msg: DtmfMessage): Promise<void> {
    await this.bound();
    const callId = this.boundCallId;
    if (!this.agent || !callId) {
      this.log.warn("dtmf before setup ignored");
      return;
    }
    if (!(await this.checkEpoch())) return;
    this.log.info("dtmf");
    this.agent.noteDtmf(msg.digit);
    await this.persist("dtmf turn", () =>
      this.callStore.appendTurn(
        callId,
        { role: "caller", content: dtmfTurnContent(msg.digit) },
        undefined,
        this.identityEpoch ?? undefined,
      ),
    );
  }

  /** Ends the relay. Twilio then posts the <Connect action> URL with HandoffData. */
  private async end(reason: string, handoffData: Record<string, unknown>): Promise<void> {
    if (this.ended) return;
    this.log.info({ reason, callSid: this.callSid }, "ending relay");
    await this.publish({ type: "end", handoffData: JSON.stringify({ ...handoffData, reason }) });
    this.ended = true;
    if (this.epochMonitor) clearInterval(this.epochMonitor);
    this.epochMonitor = null;
    this.closeLedger();
  }

  private closeLedger(): void {
    void (this.turn?.done ?? Promise.resolve()).finally(() => this.ledger.close());
  }

  private close(): void {
    if (this.ended) return;
    this.ended = true;
    if (this.epochMonitor) clearInterval(this.epochMonitor);
    this.epochMonitor = null;
    this.turn?.controller.abort();
    this.closeLedger();
    this.socket.close();
  }

  private async publish(msg: OutboundMessage, epoch = this.identityEpoch): Promise<boolean> {
    if (this.ended || !this.boundCallId || !epoch) return false;
    try {
      const said = msg.type === "text" ? { ...msg, token: speakable(msg.token) } : msg;
      await this.callStore.runWithIdentityEpoch(this.boundCallId, epoch, () =>
        this.socket.send(said),
      );
      return true;
    } catch {
      this.close();
      return false;
    }
  }

  private async checkEpoch(): Promise<boolean> {
    if (this.ended || !this.boundCallId || !this.identityEpoch) return false;
    try {
      await this.callStore.runWithIdentityEpoch(
        this.boundCallId,
        this.identityEpoch,
        () => undefined,
      );
      return true;
    } catch {
      this.close();
      return false;
    }
  }

  private async persist<T>(what: string, fn: () => Promise<T>): Promise<T | null> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof Error && err.message === "Identity epoch mismatch") {
        this.close();
        return null;
      }
      this.log.error({ what }, "persistence failed; continuing the call");
      return null;
    }
  }
}

function withoutFiller(heard: string, filler: string): string {
  if (filler.length === 0) return heard;
  if (heard.startsWith(filler)) return heard.slice(filler.length);
  if (filler.startsWith(heard)) return "";
  return heard;
}

function summarizeTool(ev: AgentToolEvent): string {
  const outcome = ev.isError ? "failed" : "ok";
  const output =
    typeof ev.output === "string"
      ? ev.output
      : ev.output === undefined
        ? ""
        : JSON.stringify(ev.output);
  return `${ev.name} ${outcome}: ${output.slice(0, 200)}`;
}
