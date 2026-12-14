import { randomUUID } from "node:crypto";
import type { Span } from "@opentelemetry/api";
import { and, eq } from "drizzle-orm";
import { emergencyDisposition, safetyInstruction } from "../agent/emergency.js";
import { ANSWER_HEDGE_MS } from "../agent/hedged-stream.js";
import type { OpeningRoute } from "../agent/opening-router.js";
import {
  ModelRequestLedger,
  type PhysicalCall,
  type PhysicalClock,
} from "../agent/physical-call.js";
import { type ModelRequest, SpeculationPool } from "../agent/speculation.js";
import {
  describesFireRisk,
  emergencyAcknowledgement,
  FIRE_SAFETY_NOTICE,
  FIRST_HOLD_PHRASE_MS,
  HOLD_PHRASES,
  QUIET_CLOSING_TOOLS,
  SECOND_HOLD_PHRASE_MS,
  SERVER_ACKNOWLEDGEMENTS,
  speakable,
} from "../agent/speech.js";
import type { AgentEndCallEvent, CallContext, VoiceAgentFactory } from "../agent/types.js";
import type { Fence } from "../calls/fence.js";
import type { CallStore } from "../calls/store.js";
import { parseHistoryBoundary, retellBoundaryMatches } from "../channels/history-boundary.js";
import type { Db } from "../db/client.js";
import { properties } from "../db/schema.js";
import type { CallerRecognition } from "../integrations/pms/recognition.js";
import { configuredSession, type LineRevision, validateSessionSnapshot } from "../lines/config.js";
import { departmentOffer } from "../lines/routing.js";
import { WorkflowSelectionError } from "../lines/workflow-state.js";
import type { Logger } from "../logger.js";
import type { Metrics } from "../metrics.js";
import type { RetellSessionStopReason } from "../telemetry/catalog.js";
import { startSpan, whileSpanCurrent, withSpan } from "../telemetry/trace.js";
import { recordUsage } from "../telemetry/usage.js";
import {
  parseRetellRequest,
  type ResponseRequest,
  type RetellOutbound,
  spokenTurns,
  type Utterance,
  writtenTranscript,
} from "./protocol.js";
import {
  type RoutingCheck,
  type RoutingCheckOutcome,
  startRoutingCheck as startHedgedRoutingCheck,
} from "./routing-check.js";
import { pendingEmergencyCallback, retellTurnInput } from "./turn-input.js";

export const RESPONSE_FAILURE_TEXT =
  "I am having trouble right now. Please contact the office directly.";
export const RESPONSE_TIMEOUT_MS = 30_000;

export type RetellSocket = {
  send(message: RetellOutbound): void;
  close(): void;
  closeGracefully?(): void;
};
export type RetellSessionOptions = {
  callId: string;
  configured?: boolean;
  fence?: Fence;
  identityEpoch: string;
  providerCallId: string;
  socket: RetellSocket;
  store: CallStore;
  factory: VoiceAgentFactory;
  log: Logger;
  openingGreeting?: string;
  emergencyTransferNumber?: string;
  destinationAllowed?: (number: string, orgId: string) => Promise<boolean>;
  routingSafetyCounter?: Pick<Metrics, "routingSafety">["routingSafety"];
  responseTimeoutMs?: number;
  idleTimeoutMs?: number;
  firstHoldPhraseMs?: number;
  secondHoldPhraseMs?: number;
  openingRouter?: boolean;
  answerHedge?: boolean;
  answerHedgeLines?: ReadonlySet<string>;
  interruptionSensitivity?: number;
  answerHedgeMs?: number;
};

function callerWordCount(transcript: readonly Utterance[]): number {
  let count = 0;
  for (const turn of transcript)
    if (turn.role === "user") count += turn.content.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
  return count;
}

export function callerAddedWords(
  before: readonly Utterance[],
  after: readonly Utterance[],
): boolean {
  return callerWordCount(after) - callerWordCount(before) >= 2;
}

function openingWords(transcript: readonly Utterance[]) {
  const lastAgent = transcript.findLastIndex((turn) => turn.role === "agent");
  return {
    assistantLastSaid: transcript[lastAgent]?.content ?? null,
    callerSaid: transcript
      .slice(lastAgent + 1)
      .filter((turn) => turn.role === "user")
      .map((turn) => turn.content)
      .join(" "),
  };
}

export function retellGreeting(_recognition: CallerRecognition): string {
  return "Thanks for calling the maintenance line. What can I help you with?";
}

export function configuredGreeting(revision: LineRevision, propertyName?: string | null): string {
  const name = propertyName?.trim();
  return revision.template?.id === "front_desk" && name
    ? `Thanks for calling ${name}. How can I help?`
    : "Thanks for calling. How can I help?";
}

export async function openingGreeting(
  db: Db,
  call: {
    orgId: string;
    propertyId: string;
    sessionConfigSnapshot: string | null;
    recognition: CallerRecognition;
  },
): Promise<string> {
  const snapshot = validateSessionSnapshot(call.sessionConfigSnapshot, call.propertyId);
  if (snapshot.kind !== "configured") return retellGreeting(call.recognition);
  if (snapshot.revision.template?.id !== "front_desk") return configuredGreeting(snapshot.revision);
  try {
    const property = await db.query.properties.findFirst({
      columns: { name: true },
      where: and(eq(properties.id, call.propertyId), eq(properties.orgId, call.orgId)),
    });
    return configuredGreeting(snapshot.revision, property?.name);
  } catch {
    return configuredGreeting(snapshot.revision);
  }
}

type TurnTiming = PhysicalClock;

type SessionStop =
  | { reason: "watchdog"; gapMs: number }
  | { reason: Exclude<RetellSessionStopReason, "watchdog"> };

const STOP_LEVELS: Record<RetellSessionStopReason, "info" | "warn"> = {
  watchdog: "warn",
  invalid_frame: "warn",
  lease_lost: "warn",
  finalized: "info",
  drain: "info",
  shutdown: "info",
  socket_error: "warn",
  sync_rejected: "warn",
  stale_epoch: "warn",
  publish_failed: "warn",
  processing_failed: "warn",
  identity_switch: "info",
};

function heldStreams(timing: TurnTiming, message: string, race?: string): SpeculationPool {
  return new SpeculationPool(
    (summary, discarded) => {
      timing.log.info(
        { ...summary, atMs: Math.round(performance.now() - timing.receivedAt) },
        message,
      );
      for (const usage of discarded)
        recordUsage("tangerine.llm.turn", {
          model: usage.model,
          channel: "voice",
          input_tokens: usage.input,
          output_tokens: usage.output,
          ...(usage.cacheRead ? { cache_read_tokens: usage.cacheRead } : {}),
          ...(usage.cacheWrite === null ? {} : { cache_write_tokens: usage.cacheWrite }),
          usage_status: usage.status,
          speculative: "discarded",
        });
    },
    timing,
    race,
  );
}

function routingCheckFields(check: RoutingCheckOutcome, timing: TurnTiming) {
  return {
    result: check.result,
    ms: check.ms,
    startMs: Math.round(check.startedAt - timing.receivedAt),
    ...(check.attempts > 0 ? { retries: Math.max(0, check.attempts - check.requests) } : {}),
    hedged: check.requests === 2,
    ...(check.answeredBy ? { answeredBy: check.answeredBy } : {}),
    ...(check.firstByteMs === undefined ? {} : { firstByteMs: check.firstByteMs }),
  };
}

type TurnSpeech = {
  toolConsidered: boolean;
  holdPhrases: number;
  holdPhraseSentAt: number | null;
  emergencySaid: boolean;
  answered: boolean;
  closing: boolean;
  textOpen: boolean;
  callerTalking: boolean;
  armHoldPhrase?: () => void;
};

export class RetellSession {
  private latestResponseId = 0;
  private openingTurn: "awaiting_caller" | "responding" | "completed" = "awaiting_caller";
  private pending: ResponseRequest | null = null;
  private pendingReceivedAt = 0;
  private transcript: Utterance[] | null = null;
  private answering: { transcript: readonly Utterance[]; spoken: TurnSpeech } | null = null;
  private running: Promise<void> | null = null;
  private controller: AbortController | null = null;
  private closed = false;
  private resetting = false;
  private fireSafetySaid = false;
  private readonly spokenSentences = new Set<string>([FIRE_SAFETY_NOTICE]);
  private spokenSentencesLoaded: Promise<void> | null = null;
  private publications: Promise<void> = Promise.resolve();
  private stalePublicationEpochs = new Set<string>();
  private lastFrameAt = Date.now();
  private conversation: Span | null = null;
  private turns = 0;
  private readonly watchdog: ReturnType<typeof setInterval>;
  private readonly ledger = new ModelRequestLedger((row) => {
    void Promise.resolve()
      .then(() => this.opts.store.recordModelRequest(this.opts.callId, row))
      .catch((err: unknown) => this.opts.log.warn({ err }, "model request record failed"));
  });

  constructor(private readonly opts: RetellSessionOptions) {
    if (opts.openingGreeting) this.spokenSentences.add(opts.openingGreeting);
    this.watchdog = setInterval(() => {
      const gapMs = Date.now() - this.lastFrameAt;
      if (gapMs > (opts.idleTimeoutMs ?? 4000)) this.stop({ reason: "watchdog", gapMs });
    }, 250);
    this.watchdog.unref();
  }

  start(greeting: string | null): void {
    this.conversation ??= startSpan("conversation", {
      channel: "voice",
      provider: "retell",
      direction: "inbound",
    });
    this.send({ response_type: "config", config: { auto_reconnect: true, call_details: false } });
    const sensitivity = this.opts.interruptionSensitivity;
    if (sensitivity !== undefined)
      this.send({
        response_type: "update_agent",
        agent_config: { interruption_sensitivity: sensitivity },
      });
    this.opts.log.info(
      {
        callId: this.opts.callId,
        providerCallId: this.opts.providerCallId,
        interruptionSensitivity: sensitivity ?? null,
      },
      "Retell session started",
    );
    this.send({
      response_type: "response",
      response_id: 0,
      content: greeting ?? "",
      content_complete: true,
      no_interruption_allowed: true,
    });
  }

  receive(raw: string): void {
    if (this.closed) return;
    const request = parseRetellRequest(raw);
    if (!request) {
      this.stop({ reason: "invalid_frame" });
      return;
    }
    this.lastFrameAt = Date.now();
    if (request.interaction_type === "ping_pong") {
      this.send({ response_type: "ping_pong", timestamp: request.timestamp });
      return;
    }
    if (request.interaction_type === "call_details") return;
    if ("response_id" in request) {
      if (request.response_id <= this.latestResponseId) return;
      if (
        this.openingTurn === "awaiting_caller" &&
        request.interaction_type === "response_required" &&
        request.transcript.some((turn) => turn.role === "user")
      )
        this.openingTurn = "responding";
      this.latestResponseId = request.response_id;
      this.controller?.abort();
      this.pending = request;
      this.pendingReceivedAt = performance.now();
    }
    if (
      request.interaction_type === "update_only" &&
      this.answering &&
      callerAddedWords(this.answering.transcript, request.transcript)
    )
      this.answering.spoken.callerTalking = true;
    this.transcript = request.transcript;
    this.pump();
  }

  stop(stop: SessionStop, graceful = false): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.watchdog);
    this.conversation?.end();
    this.conversation = null;
    this.pending = null;
    this.controller?.abort();
    void (this.running ?? Promise.resolve()).finally(() => this.ledger.close());
    if (graceful && this.opts.socket.closeGracefully) this.opts.socket.closeGracefully();
    else this.opts.socket.close();
    this.opts.log[STOP_LEVELS[stop.reason]](
      { callId: this.opts.callId, ...stop },
      "Retell session stopped",
    );
  }

  async drain(): Promise<void> {
    this.stop({ reason: "drain" });
    await this.running;
    await this.publications;
    if (this.transcript) {
      const spoken = this.transcript;
      this.transcript = null;
      await this.loadSpokenSentences();
      const transcript = this.written(spoken);
      await this.opts.store.syncRetellTranscript(
        this.opts.callId,
        spokenTurns(transcript),
        this.opts.fence,
        this.opts.identityEpoch,
      );
    }
  }

  private send(
    outbound: RetellOutbound,
    epoch = this.opts.identityEpoch,
    valid: () => boolean = () => true,
    onSent: () => void = () => undefined,
  ): Promise<void> {
    const message =
      outbound.response_type === "response"
        ? { ...outbound, content: this.spoken(outbound.content) }
        : outbound;
    if (!this.opts.configured) {
      const publication = this.publications.then(async () => {
        if (this.closed) return;
        await this.opts.store.runWithIdentityEpoch(this.opts.callId, epoch, () => {
          if (!this.closed && valid()) {
            this.opts.socket.send(message);
            onSent();
          }
        });
      });
      this.publications = publication.catch(() => {
        if (!this.resetting) this.stop({ reason: "publish_failed" });
      });
      return this.publications;
    }
    let authorized = false;
    const publication = this.publications.then(async () => {
      if (this.closed) return;
      const publish = () => {
        authorized = true;
        if (!this.closed && valid()) {
          this.opts.socket.send(message);
          if (
            this.openingTurn === "responding" &&
            message.response_type === "response" &&
            message.response_id > 0 &&
            message.content_complete
          )
            this.openingTurn = "completed";
          onSent();
        }
      };
      if (this.opts.fence)
        await this.opts.store.runWithIdentityEpoch(
          this.opts.callId,
          epoch,
          publish,
          undefined,
          this.opts.fence,
        );
      else await this.opts.store.runWithIdentityEpoch(this.opts.callId, epoch, publish);
    });
    this.publications = publication.catch((error: unknown) => {
      if (
        !authorized &&
        this.running &&
        error instanceof Error &&
        error.message === "Identity epoch mismatch"
      ) {
        this.stalePublicationEpochs.add(epoch);
        return;
      }
      if (!this.resetting) this.stop({ reason: "publish_failed" });
    });
    return this.publications;
  }

  private spoken(text: string): string {
    const said = speakable(text);
    if (said !== text && text.trim()) this.spokenSentences.add(text.trim());
    return said;
  }

  private loadSpokenSentences(): Promise<void> {
    this.spokenSentencesLoaded ??= Promise.resolve()
      .then(() => this.opts.store.fireSafetyNotice(this.opts.callId))
      .then(
        (notice) => {
          if (notice) this.spokenSentences.add(notice);
        },
        () => undefined,
      );
    return this.spokenSentencesLoaded;
  }

  private written(transcript: Utterance[]): Utterance[] {
    return writtenTranscript(transcript, this.spokenSentences);
  }

  private pump(): void {
    if (this.running || this.closed) return;
    this.running = this.run()
      .catch(() => {
        this.opts.log.error({ callId: this.opts.callId }, "Retell session processing failed");
        this.stop({ reason: "processing_failed" });
      })
      .finally(() => {
        this.running = null;
        if (!this.closed && (this.pending || this.transcript)) this.pump();
      });
  }

  private async run(): Promise<void> {
    while (!this.closed && (this.transcript || this.pending)) {
      await this.loadSpokenSentences();
      const transcript = this.transcript && this.written(this.transcript);
      this.transcript = null;
      if (!this.opts.configured) {
        if (
          transcript &&
          !(await this.opts.store.syncRetellTranscript(
            this.opts.callId,
            spokenTurns(transcript),
            this.opts.fence,
            this.opts.identityEpoch,
          ))
        ) {
          this.stop({ reason: "sync_rejected" });
          return;
        }
      } else if (transcript) {
        try {
          if (
            !(await this.opts.store.syncRetellTranscript(
              this.opts.callId,
              spokenTurns(transcript),
              this.opts.fence,
              this.opts.identityEpoch,
            ))
          ) {
            this.stop({ reason: "sync_rejected" });
            return;
          }
        } catch (error) {
          if (
            !(error instanceof Error) ||
            error.message !== "Identity epoch mismatch" ||
            !this.opts.fence
          )
            throw error;
          await this.publications;
          const recovered = await this.opts.store.runWithRetellEmergencyEpoch(
            this.opts.callId,
            this.opts.identityEpoch,
            this.opts.fence,
            (call) => ({
              epoch: call.identityEpoch as string,
              boundary: parseHistoryBoundary(call.historyBoundary),
            }),
          );
          if (recovered.boundary.kind === "retell") {
            const tools = (await this.opts.store.listTurns(this.opts.callId)).filter(
              (turn) => turn.role === "tool",
            );
            if (
              !retellBoundaryMatches(
                recovered.boundary,
                this.transcript ? this.written(this.transcript) : transcript,
                tools,
              )
            )
              throw error;
          }
          this.opts.identityEpoch = recovered.epoch;
          this.transcript ??= transcript;
          continue;
        }
      }
      const request = this.pending;
      this.pending = null;
      if (request)
        await this.respond(
          { ...request, transcript: this.written(request.transcript) },
          this.pendingReceivedAt,
        );
    }
  }

  private async fireSafetyNotice(transcript: readonly Utterance[]): Promise<string | null> {
    if (this.fireSafetySaid) return null;
    const caller = transcript
      .filter((turn) => turn.role === "user")
      .map((turn) => turn.content)
      .join("\n");
    if (!describesFireRisk(caller)) return null;
    const notice = await this.opts.store
      .fireSafetyNotice(this.opts.callId)
      .catch(() => FIRE_SAFETY_NOTICE);
    if (
      !notice ||
      transcript.some((turn) => turn.role === "agent" && turn.content.includes(notice))
    )
      return null;
    return notice;
  }

  private async respond(request: ResponseRequest, receivedAt: number): Promise<void> {
    this.turns += 1;
    const timing: TurnTiming = {
      receivedAt,
      log: this.opts.log.child({ callId: this.opts.callId, responseId: request.response_id }),
      responseId: request.response_id,
      ledger: this.ledger,
    };
    const turnSpan = startSpan("agent.turn", { channel: "voice", "turn.index": this.turns });
    const conversation = this.conversation;
    const spoken: TurnSpeech = {
      toolConsidered: false,
      holdPhrases: 0,
      holdPhraseSentAt: null,
      emergencySaid: false,
      answered: false,
      textOpen: false,
      closing: false,
      callerTalking: false,
    };
    const answering = { transcript: request.transcript, spoken };
    this.answering = answering;
    await (conversation
      ? whileSpanCurrent(conversation, () =>
          withSpan(turnSpan, () => this.respondWithin(request, 0, spoken, timing)),
        )
      : withSpan(turnSpan, () => this.respondWithin(request, 0, spoken, timing)));
    if (this.answering === answering) this.answering = null;
  }

  private openingRouterRevision(ctx: NonNullable<Awaited<ReturnType<CallStore["loadContext"]>>>) {
    if (this.opts.openingRouter === false || !ctx.call.sessionConfigSnapshot) return null;
    const snapshot = validateSessionSnapshot(ctx.call.sessionConfigSnapshot, ctx.call.propertyId);
    return snapshot.kind === "configured" ? snapshot.revision : null;
  }

  private async routeOpening(
    route: NonNullable<VoiceAgentFactory["routeOpening"]>,
    request: ResponseRequest,
    revision: LineRevision,
    signal: AbortSignal,
    timing: TurnTiming,
    onPhysical: (call: PhysicalCall) => void,
  ): Promise<OpeningRoute> {
    const startMs = Math.round(performance.now() - timing.receivedAt);
    const result = await route({
      revision,
      ...openingWords(request.transcript),
      signal,
      clock: timing,
      onPhysical,
    }).catch((): OpeningRoute => ({ kind: "error", reason: "provider_error" }));
    const endMs = Math.round(performance.now() - timing.receivedAt);
    timing.log.info(
      {
        startMs,
        endMs,
        durationMs: endMs - startMs,
        outcome: result.kind,
        workflowId: result.kind === "workflow" ? result.workflowId : null,
        ...(result.kind === "error" ? { reason: result.reason } : {}),
      },
      "opening router finished",
    );
    return result;
  }

  private answerHedged(ctx: NonNullable<Awaited<ReturnType<CallStore["loadContext"]>>>): boolean {
    if (this.opts.answerHedge) return true;
    const lines = this.opts.answerHedgeLines;
    if (!lines || !ctx.call.sessionConfigSnapshot) return false;
    const snapshot = validateSessionSnapshot(ctx.call.sessionConfigSnapshot, ctx.call.propertyId);
    return snapshot.kind === "configured" && lines.has(snapshot.revision.lineId);
  }

  private async openingHold(
    context: CallContext,
    callerText: string,
    timing: TurnTiming,
    signal: AbortSignal,
    race: string,
  ): Promise<SpeculationPool | undefined> {
    const candidate = await this.opts.factory
      .create(context, timing.log.child({ hold: true }))
      .openingRequest?.(callerText)
      .catch(() => null);
    if (!candidate || signal.aborted) return undefined;
    const hold = heldStreams(timing, "opening hold finished", race);
    try {
      hold.start([candidate]);
    } catch {
      return undefined;
    }
    return hold;
  }

  private async respondWithin(
    request: ResponseRequest,
    transitions: number,
    spoken: TurnSpeech,
    timing: TurnTiming,
    emergencyEvidence?: Utterance[],
  ): Promise<void> {
    const sinceRequest = () => Math.round(performance.now() - timing.receivedAt);
    if (transitions > 0)
      timing.log.info({ atMs: sinceRequest(), transitions }, "workflow re-entry started");
    let chunksSent = 0;
    let frameText = false;
    const controller = new AbortController();
    this.controller = controller;
    let hold: SpeculationPool | undefined;
    controller.signal.addEventListener(
      "abort",
      () => hold?.end(this.closed ? "closed" : "interrupted"),
      { once: true },
    );
    const current = () =>
      !this.closed && !controller.signal.aborted && request.response_id === this.latestResponseId;
    const publicationCurrent = () => !this.closed && request.response_id === this.latestResponseId;
    let finished = false;
    let publishedFinal = false;
    let publishedTransfer = false;
    let emergency: { data: Record<string, unknown> | null } | null = null;
    const latestEmergency = async () => {
      const call = await this.opts.store.findById(this.opts.callId);
      if (call?.handoffReason === "emergency") emergency = { data: call.handoffData };
      return emergency;
    };
    const afterText = (content: string) =>
      spoken.textOpen && /^\S/.test(content) ? ` ${content}` : content;
    const finish = (
      content: string,
      action: Partial<RetellOutbound> = {},
      allowAborted = false,
    ) => {
      if (!(allowAborted ? publicationCurrent() : current()) || finished || publishedFinal) return;
      finished = true;
      this.send(
        {
          response_type: "response",
          response_id: request.response_id,
          content: afterText(content),
          content_complete: true,
          ...action,
        } as RetellOutbound,
        this.opts.identityEpoch,
        publicationCurrent,
        () => {
          publishedFinal = true;
          if ("transfer_number" in action && action.transfer_number) publishedTransfer = true;
          timing.log.info(
            {
              atMs: sinceRequest(),
              chunks: chunksSent,
              transfer: "transfer_number" in action && Boolean(action.transfer_number),
              endCall: "end_call" in action && action.end_call === true,
            },
            "response completed",
          );
        },
      );
    };
    const timer = setTimeout(() => {
      finish(RESPONSE_FAILURE_TEXT);
      controller.abort();
    }, this.opts.responseTimeoutMs ?? RESPONSE_TIMEOUT_MS);
    timer.unref();
    let speechInFlight = false;
    let holdTimer: ReturnType<typeof setTimeout> | undefined;
    let quiet = request.interaction_type === "reminder_required" || emergencyEvidence !== undefined;
    let levelOver = false;
    const emergencyWorkflow = emergencyEvidence
      ? Promise.resolve(true)
      : this.opts.configured && this.opts.store.isEmergencyWorkflow
        ? this.opts.store.isEmergencyWorkflow(this.opts.callId)
        : Promise.resolve(false);
    const phraseSent = (kind: string) =>
      timing.log.info({ kind, atMs: sinceRequest() }, "server phrase sent");
    const holdPhraseAllowed = () =>
      !levelOver &&
      !quiet &&
      !spoken.closing &&
      !spoken.answered &&
      !spoken.emergencySaid &&
      !spoken.callerTalking &&
      spoken.holdPhrases < HOLD_PHRASES.length;
    const sayHoldPhrase = async () => {
      if (await emergencyWorkflow.catch(() => true)) return;
      if (!holdPhraseAllowed() || speechInFlight || finished || !current()) return;
      const kind = HOLD_PHRASES[spoken.holdPhrases];
      if (!kind) return;
      spoken.holdPhrases += 1;
      this.send(
        {
          response_type: "response",
          response_id: request.response_id,
          content: `${SERVER_ACKNOWLEDGEMENTS[kind]} `,
          content_complete: false,
        },
        this.opts.identityEpoch,
        publicationCurrent,
        () => {
          spoken.holdPhraseSentAt = performance.now();
          phraseSent(kind);
          spoken.armHoldPhrase?.();
        },
      );
    };
    const armHoldPhrase = () => {
      clearTimeout(holdTimer);
      if (!holdPhraseAllowed()) return;
      if (spoken.holdPhrases > 0 && spoken.holdPhraseSentAt === null) return;
      const due =
        spoken.holdPhraseSentAt === null
          ? timing.receivedAt + (this.opts.firstHoldPhraseMs ?? FIRST_HOLD_PHRASE_MS)
          : spoken.holdPhraseSentAt + (this.opts.secondHoldPhraseMs ?? SECOND_HOLD_PHRASE_MS);
      holdTimer = setTimeout(() => void sayHoldPhrase(), Math.max(0, due - performance.now()));
      holdTimer.unref();
    };
    void emergencyWorkflow.then(
      (inWorkflow) => {
        if (!inWorkflow) return;
        quiet = true;
        clearTimeout(holdTimer);
      },
      () => undefined,
    );
    spoken.armHoldPhrase = armHoldPhrase;
    armHoldPhrase();
    const routingCheck = new AbortController();
    const stopBackgroundWork = () => {
      levelOver = true;
      routingCheck.abort();
      clearTimeout(holdTimer);
    };
    const finishEmergency = (data: Record<string, unknown> | null, allowAborted = false) => {
      const disposition = emergencyDisposition(data, this.opts.emergencyTransferNumber ?? null);
      finish(
        disposition.text,
        {
          no_interruption_allowed: true,
          ...(disposition.transferNumber
            ? { transfer_number: disposition.transferNumber }
            : disposition.endCall
              ? { end_call: true }
              : {}),
        },
        allowAborted,
      );
    };
    const endDiscardedSession = async (
      epoch: string,
      handoffReason: string | null,
      handoffData: Record<string, unknown> | null,
      announceReset: boolean,
    ) => {
      if (this.opts.configured) {
        this.opts.identityEpoch = epoch;
        if (!publicationCurrent()) return;
      }
      this.resetting = true;
      finished = true;
      if (!this.opts.configured) {
        this.pending = null;
        this.transcript = null;
        controller.abort();
      }
      const emergency = handoffReason === "emergency";
      const transfer = emergency
        ? emergencyDisposition(handoffData, this.opts.emergencyTransferNumber ?? null)
            .transferNumber
        : null;
      const safety = emergency ? safetyInstruction(handoffData?.emergencyType, "voice") : "";
      const closing =
        emergency && handoffData?.emergencyType === "person_in_danger"
          ? emergencyDisposition(handoffData, null).text
          : transfer
            ? `${safety}Your emergency has been logged. Please contact the office directly for assistance. Connecting you to the emergency line now.`
            : `${safety}${emergency ? "Your emergency has been logged. " : ""}Please contact the office directly for assistance.`;
      this.opts.log.info(
        {
          reason: "identity_switch",
          disposition: transfer ? "emergency_transfer" : "office_contact_end",
        },
        "Retell session closed after identity switch",
      );
      await this.send(
        {
          response_type: "response",
          response_id: request.response_id,
          content: afterText(`${announceReset ? "Thanks for clarifying. " : ""}${closing}`),
          content_complete: true,
          no_interruption_allowed: true,
          ...(transfer ? { transfer_number: transfer } : { end_call: true }),
        },
        epoch,
        ...(this.opts.configured ? ([publicationCurrent] as const) : []),
      );
      if (!this.opts.configured) this.stop({ reason: "identity_switch" }, true);
      else if (publicationCurrent()) {
        this.pending = null;
        this.transcript = null;
        controller.abort();
        this.stop({ reason: "identity_switch" }, true);
      } else this.resetting = false;
    };
    const recoverPersistedEmergency = async () => {
      const call = await this.opts.store.findById(this.opts.callId);
      if (
        call?.handoffReason !== "emergency" ||
        !call.identityEpoch ||
        call.identityEpoch === this.opts.identityEpoch ||
        !configuredSession(call.sessionConfigSnapshot, call.propertyId)
      )
        return false;
      if (parseHistoryBoundary(call.historyBoundary).kind === "discard") {
        await endDiscardedSession(call.identityEpoch, call.handoffReason, call.handoffData, true);
        return true;
      }
      this.opts.identityEpoch = call.identityEpoch;
      finished = false;
      finishEmergency(call.handoffData, true);
      return true;
    };
    try {
      let phaseStartedAt = performance.now();
      const phaseMs = () => {
        const now = performance.now();
        const ms = Math.round(now - phaseStartedAt);
        phaseStartedAt = now;
        return ms;
      };
      const ctx = await this.opts.store.loadContext(this.opts.callId);
      if (ctx?.call.status !== "in_progress" || !current()) return;
      const persisted = await this.opts.store.listTurns(this.opts.callId);
      await this.opts.store.runWithIdentityEpoch(
        this.opts.callId,
        this.opts.identityEpoch,
        () => undefined,
      );
      if (!current()) return;
      const contextMs = phaseMs();
      const boundary = parseHistoryBoundary(ctx.call.historyBoundary);
      if (boundary.kind === "discard") {
        await endDiscardedSession(
          this.opts.identityEpoch,
          ctx.call.handoffReason,
          ctx.call.handoffData,
          false,
        );
        return;
      }
      const pendingEmergency = pendingEmergencyCallback(
        ctx.call,
        this.opts.emergencyTransferNumber ?? null,
      );
      if (ctx.call.handoffReason === "emergency" && !pendingEmergency) {
        finishEmergency(ctx.call.handoffData);
        return;
      }
      let routingReturned = false;
      if (
        ctx.call.handoffReason === "routing_transfer" &&
        ctx.call.handoffData?.outcome === "attempted"
      ) {
        if (
          await this.opts.store.routingHandoffReturned(
            this.opts.callId,
            this.opts.identityEpoch,
            this.opts.fence,
          )
        ) {
          routingReturned = true;
          if (request.transcript.at(-1)?.role !== "user") {
            finish("I could not connect you. I can take a message for the office.");
            return;
          }
        }
      }
      const configured = configuredSession(ctx.call.sessionConfigSnapshot, ctx.call.propertyId);
      let routingCheckRun: RoutingCheck | null = null;
      const startRoutingCheck = () => {
        if (routingCheckRun) return routingCheckRun;
        routingCheckRun = startHedgedRoutingCheck(
          this.opts.factory.classifyRoutingEmergency?.bind(this.opts.factory),
          request.transcript.filter((turn) => turn.role === "user").map((turn) => turn.content),
          AbortSignal.any([routingCheck.signal, controller.signal]),
          undefined,
          undefined,
          timing,
        );
        void routingCheckRun.settled.then((check) =>
          timing.log.info(routingCheckFields(check, timing), "routing emergency check settled"),
        );
        return routingCheckRun;
      };
      const checkRoutingSafety = async () => {
        const started = routingCheckRun !== null;
        const waitStartedAt = performance.now();
        const check = await startRoutingCheck().read();
        timing.log.info(
          {
            ...routingCheckFields(check, timing),
            waitMs: Math.round(performance.now() - waitStartedAt),
            startedEarly: started,
            atMs: sinceRequest(),
          },
          "routing emergency check finished",
        );
        if (check.result === "aborted") return false;
        if (check.result === "timeout" || check.result === "error") {
          const { result, reason } = check;
          this.opts.routingSafetyCounter?.add(1, { result });
          this.opts.log.warn(
            { callId: this.opts.callId, result, reason },
            "Routing emergency check did not complete",
          );
          finish("I cannot connect you right now. I can take a message for the office.");
          return false;
        }
        if (check.result === "clear") return true;
        this.opts.routingSafetyCounter?.add(1, { result: "emergency" });
        this.opts.log.warn(
          { result: "emergency" },
          "Routing emergency check detected an emergency",
        );
        const selected = await this.opts.store.routeToEmergency(
          this.opts.callId,
          ctx.call.orgId,
          ctx.call.propertyId,
          this.opts.identityEpoch,
          request.transcript,
          this.opts.fence,
        );
        this.opts.identityEpoch = selected.epoch;
        if (selected.changed)
          this.opts.log.info(
            {
              callId: this.opts.callId,
              from: selected.fromWorkflowId ?? null,
              to: selected.workflowId,
              turnIndex: selected.turnIndex,
            },
            "workflow selected",
          );
        finished = true;
        clearTimeout(timer);
        stopBackgroundWork();
        if (current() && transitions < 4)
          await this.respondWithin(request, transitions + 1, spoken, timing, request.transcript);
        return false;
      };
      let answersOffer = false;
      if (configured && request.interaction_type !== "reminder_required") {
        const snapshot = validateSessionSnapshot(
          ctx.call.sessionConfigSnapshot,
          ctx.call.propertyId,
        );
        const offer = departmentOffer(
          snapshot.revision.routing?.departments ?? [],
          request.transcript,
        );
        answersOffer = Boolean(offer);
        if (offer?.outcome === "agreed" && this.opts.configured && this.opts.destinationAllowed)
          void this.opts.store
            .routingDecision(this.opts.callId, request.transcript)
            .then((route) => {
              if (route && !routingCheck.signal.aborted) void startRoutingCheck();
            })
            .catch(() => undefined);
        if (offer?.outcome === "unclear") {
          const confirmation = [
            ...request.transcript.slice(0, -1),
            { role: "user" as const, content: "yes" },
          ];
          const route = await this.opts.store.routingDecision(this.opts.callId, confirmation);
          if (route?.department.id === offer.department.id) {
            if (!(await checkRoutingSafety()) || !current()) return;
            finish(
              offer.clarification
                ? "I can take a message for the office."
                : `Should I connect you to ${offer.department.label}, yes or no?`,
            );
            return;
          }
        }
        if (offer?.outcome === "interrupted") {
          for (const { department, retried } of offer.candidates) {
            const question = `Would you like me to connect you to ${department.label}?`;
            const route = await this.opts.store.routingDecision(this.opts.callId, [
              ...request.transcript.slice(0, -2),
              { role: "agent", content: question },
              { role: "user", content: "yes" },
            ]);
            if (route?.department.id !== department.id || !route.open) continue;
            if (!(await checkRoutingSafety()) || !current()) return;
            finish(retried ? "I can take a message for the office." : question);
            return;
          }
        }
      }
      const offersMs = phaseMs();
      const routerRevision = this.openingRouterRevision(ctx);
      const routeOpening = this.opts.factory.routeOpening?.bind(this.opts.factory);
      let routerPhysical: PhysicalCall | undefined;
      const openingRace = randomUUID();
      const routable =
        transitions === 0 &&
        routerRevision &&
        routeOpening &&
        this.openingTurn === "responding" &&
        request.interaction_type === "response_required" &&
        !answersOffer &&
        !routingReturned &&
        !pendingEmergency
          ? this.opts.store.openingRoutable(this.opts.callId).catch(() => false)
          : null;
      const routing =
        routable && routerRevision && routeOpening
          ? routable.then((open) =>
              open
                ? this.routeOpening(
                    routeOpening,
                    request,
                    routerRevision,
                    controller.signal,
                    timing,
                    (call) => {
                      routerPhysical = call;
                      call.joinRace(openingRace);
                    },
                  )
                : null,
            )
          : null;
      let identityMs = 0;
      const { context, callerText, emergencyHistory, stray } = await retellTurnInput(
        this.opts,
        request,
        ctx,
        persisted,
        {
          emergencyEvidence,
          emergencyWorkflow,
          pendingEmergency,
          onIdentityChecked: () => {
            identityMs = phaseMs();
          },
        },
      );
      if (stray === "filler_cut_off") {
        spoken.holdPhrases = HOLD_PHRASES.length;
        clearTimeout(holdTimer);
      }
      if (emergencyHistory) {
        quiet = true;
        clearTimeout(holdTimer);
      }
      timing.log.info(
        {
          transitions,
          atMs: sinceRequest(),
          contextMs,
          offersMs,
          identityMs,
          workflowStateMs: phaseMs(),
          ...(stray ? { strayTurn: stray } : {}),
        },
        "turn context ready",
      );
      hold = (await routable)
        ? await this.openingHold(context, callerText, timing, controller.signal, openingRace)
        : undefined;
      const routed = hold
        ? await Promise.race([routing, hold.output.then(() => "stream" as const)])
        : await routing;
      if (hold && routing) {
        timing.log.info(
          {
            atMs: sinceRequest(),
            winner: routed === "stream" ? "stream" : "router",
            routerOutcome: routed === "stream" ? null : (routed?.kind ?? null),
          },
          "opening race decided",
        );
        if (routed === "stream")
          void routing.then((late) => {
            if (late?.kind === "workflow")
              timing.log.info(
                { atMs: sinceRequest(), workflowId: late.workflowId },
                "opening router commit ignored",
              );
          });
      }
      if (routed !== "stream" && routed?.kind === "workflow" && current()) {
        const transitionStartedAt = performance.now();
        const selected = await this.opts.store
          .commitRoutedOpening({
            callId: this.opts.callId,
            orgId: ctx.call.orgId,
            propertyId: ctx.call.propertyId,
            epoch: this.opts.identityEpoch,
            workflowId: routed.workflowId,
            transcript: request.transcript,
            ...(routed.callerName !== undefined ? { callerName: routed.callerName } : {}),
            ...(routed.callerUnit !== undefined ? { callerUnit: routed.callerUnit } : {}),
            ...(this.opts.fence ? { fence: this.opts.fence } : {}),
          })
          .catch((error: unknown) => {
            timing.log.warn(
              {
                reason: error instanceof WorkflowSelectionError ? error.category : "internal_error",
                selectedBy: "router",
              },
              "workflow selection refused",
            );
            return null;
          });
        if (selected?.changed) {
          routerPhysical?.disposition(true, "router_commit");
          hold?.end("router_commit");
          this.opts.identityEpoch = selected.epoch;
          timing.log.info(
            {
              from: null,
              to: selected.workflowId,
              turnIndex: selected.turnIndex,
              transitionMs: Math.round(performance.now() - transitionStartedAt),
              selectedBy: "router",
            },
            "workflow selected",
          );
          timing.log.info(
            { atMs: sinceRequest(), transitions, selectedBy: "router" },
            "workflow selection committed",
          );
          spoken.toolConsidered = true;
          finished = true;
          clearTimeout(timer);
          stopBackgroundWork();
          if (current()) await this.respondWithin(request, transitions + 1, spoken, timing);
          return;
        }
      }
      routerPhysical?.disposition(false, routed === "stream" ? "stream" : (routed?.kind ?? "none"));
      const agent = this.opts.factory.create(context, timing.log);
      let endCall: AgentEndCallEvent | null = null;
      for await (const event of agent.respond(
        routingReturned
          ? `[The transfer did not complete. Address any emergency first. Otherwise say you could not connect and offer to take a message.] ${callerText}`
          : callerText,
        {
          signal: controller.signal,
          toolEvents: true,
          clock: timing,
          ...(this.answerHedged(ctx)
            ? { hedgeMs: this.opts.answerHedgeMs ?? ANSWER_HEDGE_MS }
            : {}),
          onToolExecution: (name) => {
            if (name === "select_workflow")
              timing.log.info({ atMs: sinceRequest(), transitions }, "workflow selection ready");
          },
          ...(hold && !hold.ended
            ? { claim: (sent: ModelRequest) => hold?.claim(sent) ?? null }
            : {}),
        },
      )) {
        if (event.type === "identity_reset") {
          if (event.workflow)
            timing.log.info({ atMs: sinceRequest(), transitions }, "workflow selection committed");
          const call = await this.opts.store.findById(this.opts.callId);
          if (!this.opts.configured && event.workflow && call?.handoffReason !== "emergency") {
            this.opts.identityEpoch = event.epoch;
            stopBackgroundWork();
            await this.send(
              {
                response_type: "response",
                response_id: request.response_id,
                content: afterText("What would you like help with?"),
                content_complete: true,
                no_interruption_allowed: false,
              },
              event.epoch,
            );
            return;
          }
          if (this.opts.configured && event.workflow) {
            this.opts.identityEpoch = event.epoch;
            if (call?.handoffReason === "emergency") {
              finishEmergency(call.handoffData);
            } else if (current() && transitions < 4) {
              finished = true;
              clearTimeout(timer);
              stopBackgroundWork();
              await this.respondWithin(request, transitions + 1, spoken, timing);
            } else finish("Please contact the office directly for assistance.");
            return;
          }
          await endDiscardedSession(
            event.epoch,
            call?.handoffReason ?? null,
            call?.handoffData ?? null,
            true,
          );
          return;
        } else if (event.type === "tool_start") {
          if (spoken.toolConsidered) continue;
          spoken.toolConsidered = true;
          if (QUIET_CLOSING_TOOLS.has(event.names[0] ?? "")) {
            spoken.closing = true;
            clearTimeout(holdTimer);
          }
        } else if (event.type === "emergency_classified") {
          const text = emergencyAcknowledgement(event.emergencyType, event.emergencyLogged);
          if (text && !spoken.answered && !spoken.emergencySaid && !finished && current()) {
            spoken.emergencySaid = true;
            clearTimeout(holdTimer);
            speechInFlight = true;
            const notice = this.fireSafetyNotice(request.transcript);
            let acknowledgement: string | null = null;
            await this.send(
              {
                response_type: "response",
                response_id: request.response_id,
                content: `${text} `,
                content_complete: false,
              },
              this.opts.identityEpoch,
              current,
              () => {
                acknowledgement = text;
                phraseSent("emergency");
              },
            );
            const extra = acknowledgement ? await notice : null;
            if (extra && !finished && current())
              await this.send(
                {
                  response_type: "response",
                  response_id: request.response_id,
                  content: `${extra} `,
                  content_complete: false,
                },
                this.opts.identityEpoch,
                current,
                () => {
                  this.fireSafetySaid = true;
                  acknowledgement = `${text} ${extra}`;
                  phraseSent("fireSafety");
                },
              );
            if (acknowledgement) agent.acknowledged?.(acknowledgement);
            speechInFlight = false;
          }
        } else if (event.type === "tool") {
          if (event.name === "escalate_emergency" && !event.isError)
            emergency = {
              data: {
                emergencyType: event.input.emergency_type ?? "property",
                callbackNumber: event.input.callback_number ?? null,
              },
            };
          await this.opts.store.appendTurn(
            this.opts.callId,
            {
              role: "tool",
              content:
                typeof event.output === "string" ? event.output : JSON.stringify(event.output),
              toolName: event.name,
              toolInput: event.input,
              toolOutput: { output: event.output, isError: event.isError },
              durationMs: event.durationMs ?? null,
            },
            this.opts.fence,
            this.opts.identityEpoch,
          );
        } else if (event.type === "end_call") {
          if (event.reason === "emergency" || current()) {
            if (event.reason !== "routing_transfer")
              await this.opts.store.recordHandoff(
                this.opts.callId,
                event.reason,
                event.handoffData,
                this.opts.fence,
                this.opts.identityEpoch,
              );
            endCall = event;
            if (event.reason === "emergency") emergency = { data: event.handoffData };
          }
        } else if (current() && !finished) {
          spoken.answered = true;
          clearTimeout(holdTimer);
          const content = frameText ? event.delta : afterText(event.delta);
          if (event.delta) {
            frameText = true;
            spoken.textOpen = /\S$/.test(event.delta);
          }
          this.send(
            {
              response_type: "response",
              response_id: request.response_id,
              content,
              content_complete: false,
            },
            this.opts.identityEpoch,
            publicationCurrent,
            () => {
              chunksSent += 1;
              if (chunksSent === 1)
                timing.log.info({ atMs: sinceRequest() }, "first answer chunk sent");
              else
                timing.log.debug({ atMs: sinceRequest(), chars: event.delta.length }, "chunk sent");
            },
          );
        }
      }
      const savedEmergency = await latestEmergency();
      if (
        savedEmergency &&
        (!emergencyDisposition(savedEmergency.data, this.opts.emergencyTransferNumber ?? null)
          .needsCallback ||
          endCall !== null)
      )
        finishEmergency(savedEmergency.data);
      else if (endCall?.reason === "routing_transfer") {
        const gateStartedAt = performance.now();
        const route =
          this.opts.configured && this.opts.destinationAllowed
            ? await this.opts.store.routingDecision(this.opts.callId, request.transcript)
            : null;
        const routeMs = Math.round(performance.now() - gateStartedAt);
        if (!route || !current())
          finish("I cannot connect you right now. I can take a message for the office.");
        else {
          if (!(await checkRoutingSafety())) return;
          if (!current()) return;
          const destinationStartedAt = performance.now();
          const allowed =
            route.open &&
            (await this.opts
              .destinationAllowed?.(route.department.number, route.call.orgId)
              .catch(() => false));
          const destinationMs = Math.round(performance.now() - destinationStartedAt);
          const refreshed = allowed
            ? await this.opts.store.routingDecision(this.opts.callId, request.transcript)
            : null;
          timing.log.info(
            {
              routeMs,
              destinationMs,
              refreshMs: Math.round(performance.now() - destinationStartedAt) - destinationMs,
              allowed: Boolean(allowed),
              atMs: sinceRequest(),
            },
            "routing transfer checks finished",
          );
          if (!refreshed?.open || !current()) {
            finish("I cannot connect you right now. I can take a message for the office.");
            return;
          }
          if (
            await this.opts.store.beginRoutingHandoff(
              this.opts.callId,
              this.opts.identityEpoch,
              refreshed.snapshot,
              refreshed.department.id,
              this.opts.fence,
            )
          ) {
            finish(`Connecting you to ${refreshed.department.label} now.`, {
              transfer_number: refreshed.department.number,
              show_transferee_as_caller: refreshed.department.showCallerNumber ?? false,
            });
            await this.publications;
            if (!publishedTransfer)
              await this.opts.store.cancelUnsentRoutingHandoff(
                this.opts.callId,
                this.opts.identityEpoch,
                this.opts.fence,
              );
          } else finish("I cannot connect you right now. I can take a message for the office.");
        }
      } else if (endCall) finish("", { end_call: true });
      else finish("");
    } catch {
      this.opts.log.warn({ callId: this.opts.callId }, "Retell response failed");
      if (!this.opts.configured || !(await recoverPersistedEmergency().catch(() => false))) {
        const savedEmergency = await latestEmergency().catch(() => emergency);
        if (savedEmergency) finishEmergency(savedEmergency.data);
        else finish(RESPONSE_FAILURE_TEXT);
      }
    } finally {
      hold?.end("unclaimed");
      clearTimeout(timer);
      stopBackgroundWork();
      finish("");
      if (this.opts.configured) {
        await this.publications;
        if (this.stalePublicationEpochs.has(this.opts.identityEpoch)) {
          await recoverPersistedEmergency().catch(() => false);
          await this.publications;
        }
        if (this.stalePublicationEpochs.has(this.opts.identityEpoch))
          this.stop({ reason: "stale_epoch" });
        this.stalePublicationEpochs.clear();
      }
      if (this.controller === controller) this.controller = null;
    }
  }
}
