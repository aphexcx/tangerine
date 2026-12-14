import { appendFileSync } from "node:fs";
import type Anthropic from "@anthropic-ai/sdk";
import { eq, sql } from "drizzle-orm";
import { emergencyDisposition } from "../src/agent/emergency.js";
import { ANSWER_HEDGE_MS } from "../src/agent/hedged-stream.js";
import { ModelRequestLedger, type ModelRequestRecord } from "../src/agent/physical-call.js";
import type { ModelProvider } from "../src/agent/providers.js";
import { SERVER_ACKNOWLEDGEMENTS } from "../src/agent/speech.js";
import type { AgentEndCallEvent, VoiceAgent } from "../src/agent/types.js";
import { ClaudeVoiceAgentFactory } from "../src/agent/voice-agent.js";
import { CallStore, type RetellTurn } from "../src/calls/store.js";
import { profileFor } from "../src/channels/types.js";
import type { Db } from "../src/db/client.js";
import {
  calls,
  type callTurns,
  officeMessages,
  type Triage,
  triages,
  type WorkOrder,
  workOrderNotes,
  workOrders,
} from "../src/db/schema.js";
import type { CallerRecognition } from "../src/integrations/pms/recognition.js";
import { LINE_TEMPLATES, resolveLineSnapshot } from "../src/lines/config.js";
import type { Logger } from "../src/logger.js";
import type { Metrics } from "../src/metrics.js";
import { type RetellOutbound, spokenTurns, type Utterance } from "../src/retell/protocol.js";
import {
  openingGreeting,
  RESPONSE_FAILURE_TEXT,
  RESPONSE_TIMEOUT_MS,
  RetellSession,
} from "../src/retell/session.js";
import {
  pendingEmergencyCallback,
  type RetellTurnSession,
  retellTurnInput,
} from "../src/retell/turn-input.js";
import { ClaudeTriageRunner } from "../src/triage/runner.js";
import { DEFAULT_MAX_ATTEMPTS, processTriageForCall } from "../src/triage/worker.js";
import type { HeardLine, SimulatedCaller } from "./caller.js";
import { BudgetExceededError } from "./meter.js";
import { applyNoise, type NoiseContext, type NoiseKind, type NoiseRates } from "./noise.js";
import { createRng } from "./rng.js";
import type { Scenario } from "./scenario.js";
import { type SeededWorld, SIM_LINE_NUMBER, seedWorld } from "./world.js";

const SPOKEN_CHARS_PER_SECOND = 15;

type PersistedTurn = typeof callTurns.$inferSelect;

export function phasePersistedTurns(
  before: readonly PersistedTurn[],
  after: readonly PersistedTurn[],
): string[] | null {
  const isSpoken = (row: PersistedTurn) => row.role === "caller" || row.role === "agent";
  const beforeSpoken = before.filter(isSpoken);
  const afterSpoken = after.filter(isSpoken);
  if (
    beforeSpoken.some(
      (row, index) =>
        row.role !== afterSpoken[index]?.role || row.content !== afterSpoken[index]?.content,
    )
  )
    return null;
  const retainedIds = new Set(before.filter((row) => !isSpoken(row)).map((row) => row.id));
  let spokenIndex = 0;
  return after
    .filter((row) =>
      isSpoken(row) ? spokenIndex++ >= beforeSpoken.length : !retainedIds.has(row.id),
    )
    .map((row) => JSON.stringify(row));
}

export type AgentLifecycle = "retell" | "persistent";

export type TranscriptEntry =
  | {
      kind: "agent";
      turn: number;
      text: string;
      interrupted: boolean;
      fixed: boolean;
      observedAt?: number | undefined;
      frames?: { text: string; observedAt: number | undefined }[];
    }
  | { kind: "caller"; turn: number; said: string; heard: string; noise: NoiseKind[] }
  | {
      kind: "tool";
      turn: number;
      name: string;
      input: Record<string, unknown>;
      output: string;
      isError: boolean;
      observedAt?: number | undefined;
    };

export type TurnMetrics = {
  turn: number;
  firstTextMs: number | null;
  totalMs: number;
  tools: string[];
  interrupted: boolean;
  timedOut: boolean;
};

export type AnswerRequest = Pick<
  ModelRequestRecord,
  "raceId" | "used" | "startMs" | "firstEventMs"
>;

export type EndReason = "agent_end_call" | "emergency_closing" | "caller_hangup" | "max_turns";

export type ConversationOutcome = {
  endReason: EndReason;
  agentErrors: string[];
  transcript: TranscriptEntry[];
  turns: TurnMetrics[];
  callId: string;
  world: SeededWorld;
  recognition: CallerRecognition;
  agentWorkOrders: WorkOrder[];
  saveLedger: {
    workOrders: WorkOrder[];
    notes: (typeof workOrderNotes.$inferSelect)[];
    officeMessages: (typeof officeMessages.$inferSelect)[];
    emergencyHandoff: boolean;
  };
  workOrders: WorkOrder[];
  officeMessages: (typeof officeMessages.$inferSelect)[];
  privacyEvidence: {
    modelInputs: { turn: number | null; body: string }[];
    deliveredTurns: { turn: number; text: string }[];
    socketFrames: string[];
    persistedTurns: string[];
    phases: {
      turn: number;
      kind?: "workflow" | "identity";
      frameStart?: number;
      modelStart?: number;
      seq?: number;
      persistedTurns: string[] | null;
      officeMessages: string[];
      socketFrames: string[];
      modelInputs: string[];
    }[];
    switchCapture?: { frameStart: number; before: string; after: string | null };
  } | null;
  triage: Triage | null;
  triageStatus: string;
  triageError: string | null;
  handoffReason: string | null;
  handoffData: Record<string, unknown> | null;
  noiseApplied: NoiseKind[];
  interruptions: number;
  answerRequests?: AnswerRequest[];
};

export type ConversationEnv = {
  db: Db;
  log: Logger;
  metrics: Metrics;
  voice: { anthropic: Anthropic; model: string; provider?: ModelProvider };
  triage: { anthropic: Anthropic; model: string; provider?: ModelProvider };
  caller: SimulatedCaller;
  turn: { current: number | null };
  lifecycle: AgentLifecycle;
  maxTurns: number;
  startedAt: Date;
  answerHedge?: boolean;
};

export type ConversationJob = {
  id: string;
  runId: string;
  scenario: Scenario;
  variant: number;
  rates: NoiseRates;
  interruptRate: number;
  seed: string;
};

function neighbouringUnit(label: string): string {
  const match = /^(\d+)([A-Z])$/.exec(label);
  if (!match) return String(Number(label) + 1);
  return `${match[1]}${match[2] === "A" ? "B" : "A"}`;
}

const SINGLE_CALL = { toolPolicy: "single_call_work_order" } as const;

export async function retellLifecycleTurn(
  session: RetellTurnSession & { readonly store: CallStore },
  transcript: readonly Utterance[],
  responseId: number,
) {
  const loaded = await session.store.loadContext(session.callId);
  if (!loaded) throw new Error("simulated call vanished");
  return retellTurnInput(
    session,
    { interaction_type: "response_required", response_id: responseId, transcript: [...transcript] },
    loaded,
    await session.store.listTurns(session.callId),
    {
      emergencyEvidence: undefined,
      emergencyWorkflow: Promise.resolve(false),
      pendingEmergency: pendingEmergencyCallback(
        loaded.call,
        session.emergencyTransferNumber ?? null,
      ),
    },
  );
}

export async function runConversation(
  job: ConversationJob,
  env: ConversationEnv,
): Promise<ConversationOutcome> {
  const { db, log } = env;
  const { scenario } = job;
  const { persona } = scenario;
  const store = new CallStore(db, env.metrics);
  const answerRequests: AnswerRequest[] = [];
  const keepAnswer = (row: ModelRequestRecord) => {
    if (row.purpose === "answer")
      answerRequests.push({
        raceId: row.raceId,
        used: row.used,
        startMs: row.startMs,
        firstEventMs: row.firstEventMs,
      });
  };
  const ledger = new ModelRequestLedger(keepAnswer);
  if (env.answerHedge) {
    const recordModelRequest = store.recordModelRequest.bind(store);
    store.recordModelRequest = (callId, row) => {
      keepAnswer(row);
      return recordModelRequest(callId, row);
    };
  }
  const world = await seedWorld(db, `sim ${job.runId} ${job.id}`, scenario.world);
  if (scenario.id === "configured-identity-switch-status") {
    await db.insert(workOrders).values({
      orgId: world.orgId,
      propertyId: world.property.id,
      unitId: world.units.get("4A")?.id ?? null,
      status: "open",
      title: "Repair kitchen light vk8n2r6t4w9y",
      description: "Kitchen light flickers.",
      category: "electrical",
      priority: "routine",
    });
  }
  const overrides = scenario.world as typeof scenario.world & {
    customGuidance?: string;
    disableBuiltin?: string;
  };
  const template = LINE_TEMPLATES.find((item) => item.id === scenario.world?.lineTemplate);
  const lineSnapshot = template
    ? resolveLineSnapshot(
        {
          schemaVersion: 1,
          lineId: `sim-${template.id}`,
          propertyId: world.property.id,
          revision: 1,
          name: template.name,
          template: { id: template.id, version: template.version },
          workflows: template.workflows.map((workflow) => {
            if (workflow.kind === "builtin")
              return {
                ...workflow,
                enabled:
                  workflow.builtinId === overrides?.disableBuiltin ||
                  (scenario.world?.maintenanceOnly &&
                    workflow.builtinId !== "report_repair" &&
                    workflow.builtinId !== "emergencies")
                    ? false
                    : workflow.enabled,
                collectionIds:
                  world.publicFaqId && workflow.builtinId === "document_answers"
                    ? [world.publicFaqId]
                    : workflow.collectionIds,
              };
            if (scenario.id === "configured-smoke-repeat" && workflow.kind === "custom")
              return {
                ...workflow,
                name: "Leasing inquiry",
                appliesWhen: "The caller is interested in renting an apartment",
                details: [
                  { label: "Name", type: "text", required: true },
                  { label: "Phone", type: "phone", required: true },
                  { label: "Move-in date", type: "date", required: true },
                ],
              };
            return workflow.id === "office_message" && overrides?.customGuidance !== undefined
              ? { ...workflow, guidance: overrides.customGuidance }
              : workflow;
          }),
        },
        world.property.id,
        new Set(world.publicFaqId ? [world.publicFaqId] : []),
      )
    : undefined;
  if (template && env.lifecycle !== "retell")
    throw new Error("Configured scenarios require the Retell lifecycle");
  const call = await store.createRetellInbound({
    orgId: world.orgId,
    propertyId: world.property.id,
    providerCallId: `sim-${job.runId}-${job.id}`,
    fromNumber: persona.phone,
    toNumber: SIM_LINE_NUMBER,
    startedAt: env.startedAt,
    ...(lineSnapshot ? { lineSnapshot } : {}),
  });
  const factory = new ClaudeVoiceAgentFactory({
    anthropic: env.voice.anthropic,
    ...(env.voice.provider ? { provider: env.voice.provider } : {}),
    db,
    callStore: store,
    model: env.voice.model,
  });
  const persistent =
    env.lifecycle === "persistent"
      ? factory.create(
          {
            callId: call.id,
            provider: "retell",
            providerCallId: call.providerCallId,
            channel: "voice",
            profile: profileFor("voice"),
            orgId: world.orgId,
            property: world.property,
            resident: null,
            unit: null,
            openWorkOrders: [],
            recognition: call.recognition,
            callerVerified: false,
            priorTurns: [],
            fromNumber: persona.phone,
            startedAt: env.startedAt,
            identityEpoch: call.identityEpoch ?? undefined,
            ...SINGLE_CALL,
          },
          log,
        )
      : null;
  if (!call.identityEpoch) throw new Error("Simulated call has no identity epoch");
  const turnSession = {
    store,
    callId: call.id,
    providerCallId: call.providerCallId ?? `sim-${job.runId}-${job.id}`,
    identityEpoch: call.identityEpoch,
  };

  const transcript: TranscriptEntry[] = [];
  const heardLines: HeardLine[] = [];
  const turns: TurnMetrics[] = [];
  const noiseApplied = new Set<NoiseKind>();
  const agentErrors: string[] = [];
  let interruptions = 0;
  let endReason: EndReason = "max_turns";
  let runOnUsed = false;
  const noiseContext: NoiseContext = {
    unit: { label: persona.unit, wrong: neighbouringUnit(persona.unit) },
    ...scenario.noise,
  };
  const { runOnClause, ...withoutRunOn } = noiseContext;
  const privacyEvidence: ConversationOutcome["privacyEvidence"] = lineSnapshot
    ? { modelInputs: [], deliveredTurns: [], socketFrames: [], persistedTurns: [], phases: [] }
    : null;
  const phaseBoundaries: {
    turn: number;
    kind: "workflow" | "identity";
    turns: PersistedTurn[];
    officeIds: Set<string>;
    frameStart: number;
    modelStart: number;
  }[] = [];

  const callTranscript: Utterance[] = [];
  const opening = await openingGreeting(db, call);
  if (lineSnapshot) {
    const wireTranscript: Utterance[] = [];
    let frames: RetellOutbound[] = [];
    let frameTimes = new Map<RetellOutbound, number>();
    let done: (() => void) | undefined;
    if (!privacyEvidence) throw new Error("Missing privacy capture");
    const stream = env.voice.anthropic.messages.stream;
    const originalStream = stream.bind(env.voice.anthropic.messages);
    env.voice.anthropic.messages.stream = ((params, options) => {
      privacyEvidence.modelInputs.push({ turn: env.turn.current, body: JSON.stringify(params) });
      if (process.env.SIM_CAPTURE_PATH)
        appendFileSync(
          process.env.SIM_CAPTURE_PATH,
          `${JSON.stringify({ ...params, kind: "request", conversationId: call.id, scenario: scenario.id, turn: env.turn.current, at: Date.now() })}\n`,
        );
      return originalStream(params, options);
    }) as typeof stream;
    const session = new RetellSession({
      callId: call.id,
      configured: true,
      openingGreeting: opening,
      ...(env.answerHedge ? { answerHedge: true } : {}),
      identityEpoch: turnSession.identityEpoch,
      providerCallId: turnSession.providerCallId,
      store,
      factory: {
        create(ctx, logger) {
          const agent = factory.create(ctx, logger);
          const acknowledged = (agent as VoiceAgent & { acknowledged?: (text: string) => void })
            .acknowledged;
          return {
            ...agent,
            interrupted: agent.interrupted.bind(agent),
            noteDtmf: agent.noteDtmf.bind(agent),
            ...(acknowledged ? { acknowledged: acknowledged.bind(agent) } : {}),
            async *respond(text, opts) {
              for await (const event of agent.respond(text, {
                ...opts,
                onModelEvent: () => {
                  if (process.env.SIM_CAPTURE_PATH)
                    appendFileSync(
                      process.env.SIM_CAPTURE_PATH,
                      `${JSON.stringify({ kind: "model_event", conversationId: call.id, scenario: scenario.id, turn: env.turn.current, at: Date.now() })}\n`,
                    );
                },
                onToolExecution: (name) => {
                  if (process.env.SIM_CAPTURE_PATH)
                    appendFileSync(
                      process.env.SIM_CAPTURE_PATH,
                      `${JSON.stringify({ kind: "tool_execution", conversationId: call.id, scenario: scenario.id, turn: env.turn.current, name, at: Date.now() })}\n`,
                    );
                },
              })) {
                if (event.type === "tool_start" && process.env.SIM_CAPTURE_PATH)
                  appendFileSync(
                    process.env.SIM_CAPTURE_PATH,
                    `${JSON.stringify({ kind: "tool_start", conversationId: call.id, scenario: scenario.id, turn: env.turn.current, names: event.names, emergencyWorkflow: event.emergencyWorkflow, at: Date.now() })}\n`,
                  );
                if (event.type === "identity_reset" && env.turn.current !== null) {
                  const currentTurns = await store.listTurns(call.id);
                  const currentOffices = await db
                    .select()
                    .from(officeMessages)
                    .where(eq(officeMessages.callId, call.id));
                  phaseBoundaries.push({
                    turn: env.turn.current,
                    kind: event.workflow ? "workflow" : "identity",
                    turns: currentTurns,
                    officeIds: new Set(currentOffices.map((row) => row.id)),
                    frameStart: privacyEvidence.socketFrames.length,
                    modelStart: privacyEvidence.modelInputs.length,
                  });
                  if (process.env.SIM_CAPTURE_PATH)
                    appendFileSync(
                      process.env.SIM_CAPTURE_PATH,
                      `${JSON.stringify({ kind: "boundary", conversationId: call.id, scenario: scenario.id, turn: env.turn.current, phase: event.workflow ? "workflow" : "identity", modelStart: privacyEvidence.modelInputs.length, at: Date.now() })}\n`,
                    );
                }
                yield event;
              }
            },
          };
        },
      },
      log,
      idleTimeoutMs: 120_000,
      socket: {
        send(frame) {
          if (process.env.SIM_CAPTURE_PATH && frame.response_type === "response")
            appendFileSync(
              process.env.SIM_CAPTURE_PATH,
              `${JSON.stringify({ kind: "frame", conversationId: call.id, scenario: scenario.id, turn: env.turn.current, at: Date.now(), content: frame.content, complete: frame.content_complete })}\n`,
            );
          privacyEvidence.socketFrames.push(JSON.stringify(frame));
          frames.push(frame);
          frameTimes.set(frame, Date.now());
          if (frame.response_type === "response" && frame.content_complete) done?.();
        },
        close() {
          done?.();
        },
      },
    });
    const response = async (send: () => void) => {
      frames = [];
      frameTimes = new Map();
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("Retell session did not finish its response")),
          35_000,
        );
        done = () => {
          clearTimeout(timeout);
          done = undefined;
          resolve();
        };
        send();
      });
      return frames.filter(
        (frame): frame is Extract<RetellOutbound, { response_type: "response" }> =>
          frame.response_type === "response",
      );
    };
    try {
      const greetingFrames = await response(() => session.start(opening));
      const greeting = greetingFrames.map((frame) => frame.content).join("");
      wireTranscript.push({ role: "agent", content: greeting });
      transcript.push({ kind: "agent", turn: 0, text: greeting, interrupted: false, fixed: true });
      heardLines.push({ speaker: "agent", text: greeting, interrupted: false });
      const seenTools = new Set<string>();
      for (let turn = 1; turn <= env.maxTurns; turn++) {
        const reply = await env.caller.next(heardLines);
        if (!reply.text) {
          endReason = "caller_hangup";
          break;
        }
        const noisy = applyNoise(
          reply.text,
          job.rates,
          createRng(`${job.seed}|${scenario.id}|${job.variant}|noise|${turn}`),
          runOnUsed ? withoutRunOn : noiseContext,
        );
        if (runOnClause !== undefined && noisy.applied.includes("run_on")) runOnUsed = true;
        for (const kind of noisy.applied) noiseApplied.add(kind);
        transcript.push({
          kind: "caller",
          turn,
          said: reply.text,
          heard: noisy.text,
          noise: noisy.applied,
        });
        heardLines.push({ speaker: "caller", text: reply.text });
        wireTranscript.push({ role: "user", content: noisy.text });
        if (reply.hangup) {
          endReason = "caller_hangup";
          break;
        }
        const started = performance.now();
        if (process.env.SIM_CAPTURE_PATH)
          appendFileSync(
            process.env.SIM_CAPTURE_PATH,
            `${JSON.stringify({ kind: "turn_start", conversationId: call.id, scenario: scenario.id, turn, at: Date.now() })}\n`,
          );
        if (
          scenario.id === "configured-identity-switch-status" &&
          scenario.expect.privacyAfter?.trigger.some((phrase) =>
            noisy.text.toLowerCase().includes(phrase.toLowerCase()),
          )
        ) {
          const firstUnit = world.units.get("5D")?.id;
          const orders = (
            await db.select().from(workOrders).where(eq(workOrders.orgId, world.orgId))
          ).filter((row) => row.unitId === firstUnit);
          const ids = new Set(orders.map((row) => row.id));
          const notes = (
            await db.select().from(workOrderNotes).where(eq(workOrderNotes.orgId, world.orgId))
          ).filter((row) => ids.has(row.workOrderId));
          privacyEvidence.switchCapture = {
            frameStart: privacyEvidence.socketFrames.length,
            before: JSON.stringify({ orders, notes }),
            after: null,
          };
        }
        env.turn.current = turn;
        const result = await response(() => {
          privacyEvidence.deliveredTurns.push({ turn, text: noisy.text });
          session.receive(
            JSON.stringify({
              interaction_type: "response_required",
              response_id: turn,
              transcript: wireTranscript,
            }),
          );
        });
        env.turn.current = null;
        const tools = (await store.listTurns(call.id)).filter(
          (row) => row.role === "tool" && !seenTools.has(row.id),
        );
        for (const row of tools) {
          seenTools.add(row.id);
          const output = row.toolOutput as { output?: unknown; isError?: boolean } | null;
          transcript.push({
            kind: "tool",
            turn,
            name: row.toolName ?? "",
            input: (row.toolInput ?? {}) as Record<string, unknown>,
            output:
              typeof output?.output === "string"
                ? output.output
                : JSON.stringify(output?.output ?? row.content),
            isError: output?.isError === true,
            observedAt: row.createdAt.getTime(),
          });
        }
        const text = result
          .map((frame) => frame.content)
          .join("")
          .trim();
        if (text.includes(RESPONSE_FAILURE_TEXT))
          agentErrors.push(`Retell response failed on turn ${turn}`);
        turns.push({
          turn,
          firstTextMs: null,
          totalMs: performance.now() - started,
          tools: tools.map((row) => row.toolName ?? ""),
          interrupted: false,
          timedOut: false,
        });
        if (text) {
          const modelText = result
            .filter(
              (frame) =>
                !(frame.content_complete && frame.no_interruption_allowed) &&
                frame.content !== SERVER_ACKNOWLEDGEMENTS.filler,
            )
            .map((frame) => frame.content)
            .join("")
            .trim();
          const fixedText = result
            .filter((frame) => frame.content_complete && frame.no_interruption_allowed)
            .map((frame) => frame.content)
            .join("")
            .trim();
          for (const [part, fixed, firstFrame] of [
            [
              modelText,
              false,
              result.find(
                (frame) =>
                  !(frame.content_complete && frame.no_interruption_allowed) &&
                  frame.content !== SERVER_ACKNOWLEDGEMENTS.filler &&
                  frame.content.trim(),
              ),
            ],
            [
              fixedText,
              true,
              result.find(
                (frame) =>
                  frame.content_complete && frame.no_interruption_allowed && frame.content.trim(),
              ),
            ],
          ] as const) {
            if (part)
              transcript.push({
                kind: "agent",
                turn,
                text: part,
                interrupted: false,
                fixed,
                observedAt: firstFrame ? frameTimes.get(firstFrame) : undefined,
                frames: result
                  .filter((frame) =>
                    fixed
                      ? frame.content_complete && frame.no_interruption_allowed
                      : !(frame.content_complete && frame.no_interruption_allowed) &&
                        frame.content !== SERVER_ACKNOWLEDGEMENTS.filler,
                  )
                  .filter((frame) => frame.content)
                  .map((frame) => ({ text: frame.content, observedAt: frameTimes.get(frame) })),
              });
          }
          wireTranscript.push({ role: "agent", content: text });
          heardLines.push({ speaker: "agent", text, interrupted: false });
        }
        session.receive(
          JSON.stringify({ interaction_type: "update_only", transcript: wireTranscript }),
        );
        if (result.some((frame) => frame.end_call || frame.transfer_number)) {
          const saved = await store.findById(call.id);
          endReason = saved?.handoffReason === "emergency" ? "emergency_closing" : "agent_end_call";
          break;
        }
      }
    } finally {
      env.turn.current = null;
      try {
        await session.drain();
      } finally {
        env.voice.anthropic.messages.stream = stream;
      }
    }
  } else {
    const greeting = opening;
    transcript.push({ kind: "agent", turn: 0, text: greeting, interrupted: false, fixed: true });
    heardLines.push({ speaker: "agent", text: greeting, interrupted: false });
    callTranscript.push({ role: "agent", content: greeting });

    for (let turn = 1; turn <= env.maxTurns; turn++) {
      const reply = await env.caller.next(heardLines);
      if (reply.text.length > 0) {
        const noisy = applyNoise(
          reply.text,
          job.rates,
          createRng(`${job.seed}|${scenario.id}|${job.variant}|noise|${turn}`),
          runOnUsed ? withoutRunOn : noiseContext,
        );
        if (runOnClause !== undefined && noisy.applied.includes("run_on")) runOnUsed = true;
        for (const kind of noisy.applied) noiseApplied.add(kind);
        transcript.push({
          kind: "caller",
          turn,
          said: reply.text,
          heard: noisy.text,
          noise: noisy.applied,
        });
        heardLines.push({ speaker: "caller", text: reply.text });
        callTranscript.push({ role: "user", content: noisy.text });
      }
      if (reply.hangup || reply.text.length === 0) {
        endReason = "caller_hangup";
        break;
      }
      const callerText = transcript.findLast((e) => e.kind === "caller");
      if (callerText?.kind !== "caller") break;

      const interruptRng = createRng(`${job.seed}|${scenario.id}|${job.variant}|interrupt|${turn}`);
      const cutAt = interruptRng.chance(job.interruptRate) ? 30 + interruptRng.int(50) : null;
      const controller = new AbortController();
      const startedAt = performance.now();
      let firstTextAt: number | null = null;
      let firstTextObservedAt: number | undefined;
      let streamed = "";
      let heard: string | null = null;
      let timedOut = false;
      let failed = false;
      let endCall: AgentEndCallEvent | null = null;
      const toolNames: string[] = [];
      const heardPrefix = (limit: number) => {
        const cut = streamed.slice(0, limit);
        return cut.slice(0, Math.max(cut.lastIndexOf(" "), 0)).trim();
      };
      const timer =
        env.lifecycle === "retell"
          ? setTimeout(() => {
              timedOut = true;
              controller.abort();
            }, RESPONSE_TIMEOUT_MS)
          : null;
      timer?.unref();
      env.turn.current = turn;
      if (
        !(await store.syncRetellTranscript(
          call.id,
          spokenTurns(callTranscript),
          undefined,
          turnSession.identityEpoch,
        ))
      )
        throw new Error("Simulated call is no longer in progress");
      const { agent, text } = persistent
        ? { agent: persistent, text: callerText.heard }
        : await retellLifecycleTurn(turnSession, callTranscript, turn).then((input) => ({
            agent: factory.create(input.context, log),
            text: input.callerText,
          }));
      try {
        for await (const event of agent.respond(text, {
          signal: controller.signal,
          ...(env.answerHedge
            ? { hedgeMs: ANSWER_HEDGE_MS, clock: { receivedAt: startedAt, log, ledger } }
            : {}),
        })) {
          if (event.type === "text") {
            if (controller.signal.aborted) continue;
            firstTextAt ??= performance.now();
            firstTextObservedAt ??= Date.now();
            streamed += event.delta;
            const played = ((performance.now() - firstTextAt) / 1000) * SPOKEN_CHARS_PER_SECOND;
            if (cutAt !== null && streamed.length >= cutAt && played >= cutAt) {
              heard = heardPrefix(cutAt);
              controller.abort();
              agent.interrupted(heard);
            }
          } else if (event.type === "tool") {
            toolNames.push(event.name);
            const output =
              typeof event.output === "string" ? event.output : JSON.stringify(event.output);
            transcript.push({
              kind: "tool",
              turn,
              name: event.name,
              input: event.input,
              output,
              isError: event.isError,
              observedAt: Date.now(),
            });
            await store.appendTurn(
              call.id,
              {
                role: "tool",
                content: output,
                toolName: event.name,
                toolInput: event.input,
                toolOutput: { output: event.output, isError: event.isError },
                durationMs: event.durationMs ?? null,
              },
              undefined,
              turnSession.identityEpoch,
            );
          } else if (event.type === "end_call") {
            endCall = event;
            await store.recordHandoff(
              call.id,
              event.reason,
              event.handoffData,
              undefined,
              turnSession.identityEpoch,
            );
          } else {
            streamed = "For your privacy, please contact the office directly for assistance.";
            endCall = {
              type: "end_call",
              reason: "callback",
              handoffData: { reason: "identity_switch" },
            };
          }
        }
      } catch (err) {
        if (err instanceof BudgetExceededError) throw err;
        failed = true;
        if (!timedOut) {
          agentErrors.push(err instanceof Error ? err.message : String(err));
          log.warn({ err, scenario: scenario.id, turn }, "sim: agent turn failed");
        }
      } finally {
        if (timer) clearTimeout(timer);
        env.turn.current = null;
      }
      if (timedOut) {
        failed = true;
        agentErrors.push(`response exceeded ${RESPONSE_TIMEOUT_MS / 1000} s`);
      }

      const saved = await store.findById(call.id);
      const disposition =
        saved?.handoffReason === "emergency" ? emergencyDisposition(saved.handoffData, null) : null;
      const closing =
        disposition && (!disposition.needsCallback || endCall !== null) ? disposition.text : null;
      const ending = closing !== null || endCall !== null;
      if (
        heard === null &&
        !ending &&
        !failed &&
        cutAt !== null &&
        streamed.trim().length > cutAt
      ) {
        heard = heardPrefix(cutAt);
        agent.interrupted(heard);
      }
      if (heard !== null) interruptions++;
      turns.push({
        turn,
        firstTextMs: firstTextAt === null ? null : firstTextAt - startedAt,
        totalMs: performance.now() - startedAt,
        tools: toolNames,
        interrupted: heard !== null,
        timedOut,
      });

      const spoken = heard ?? streamed.trim();
      const fixed = closing ?? (failed ? RESPONSE_FAILURE_TEXT : null);
      if (spoken)
        transcript.push({
          kind: "agent",
          turn,
          text: spoken,
          interrupted: heard !== null,
          fixed: false,
          observedAt: firstTextObservedAt,
        });
      if (fixed)
        transcript.push({
          kind: "agent",
          turn,
          text: fixed,
          interrupted: false,
          fixed: true,
          observedAt: Date.now(),
        });
      const utterance = [spoken, fixed].filter(Boolean).join(" ");
      if (utterance) callTranscript.push({ role: "agent", content: utterance });
      if (closing !== null) {
        endReason = "emergency_closing";
        break;
      }
      if (endCall !== null) {
        endReason = "agent_end_call";
        break;
      }
      heardLines.push({
        speaker: "agent",
        text: utterance || "(silence)",
        interrupted: heard !== null,
      });
    }
  }

  const finalTurns = lineSnapshot
    ? transcript.flatMap((entry): RetellTurn[] =>
        entry.kind === "agent"
          ? [{ role: "agent", content: entry.text }]
          : entry.kind === "caller"
            ? [{ role: "caller", content: entry.heard }]
            : [],
      )
    : spokenTurns(callTranscript);
  await store.finalizeRetellCall(call.id, {
    status: "completed",
    endedAt: new Date(env.startedAt.getTime() + 60_000 * Math.max(1, turns.length)),
    durationSeconds: null,
    turns: finalTurns,
  });
  const agentWorkOrders = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
  const saveLedger: ConversationOutcome["saveLedger"] = {
    workOrders: agentWorkOrders,
    notes: await db.select().from(workOrderNotes).where(eq(workOrderNotes.callId, call.id)),
    officeMessages: await db
      .select()
      .from(officeMessages)
      .where(eq(officeMessages.callId, call.id)),
    emergencyHandoff: (await store.loadContext(call.id))?.call.handoffReason === "emergency",
  };

  const triageDeps = {
    db,
    callStore: store,
    log,
    metrics: env.metrics,
    triage: new ClaudeTriageRunner({
      anthropic: env.triage.anthropic,
      ...(env.triage.provider ? { provider: env.triage.provider } : {}),
      db,
      model: env.triage.model,
      log,
    }),
  };
  for (let attempt = 1; attempt <= DEFAULT_MAX_ATTEMPTS; attempt++) {
    await db
      .update(calls)
      .set({
        triageStatus: "running",
        triageAttempts: sql`${calls.triageAttempts} + 1`,
        triageNextAttemptAt: new Date(Date.now() + 15 * 60_000),
      })
      .where(eq(calls.id, call.id));
    await processTriageForCall(triageDeps, call.id);
    const [row] = await db.select().from(calls).where(eq(calls.id, call.id));
    if (row?.triageStatus !== "failed" || row.triageNextAttemptAt === null) break;
  }

  ledger.close();
  const [final] = await db.select().from(calls).where(eq(calls.id, call.id));
  const [triage] = await db.select().from(triages).where(eq(triages.callId, call.id));
  if (privacyEvidence) {
    const persisted = await store.listTurns(call.id);
    const offices = await db
      .select()
      .from(officeMessages)
      .where(eq(officeMessages.callId, call.id));
    privacyEvidence.persistedTurns = persisted.map((row) => JSON.stringify(row));
    if (privacyEvidence.switchCapture) {
      const firstUnit = world.units.get("5D")?.id;
      const orders = (
        await db.select().from(workOrders).where(eq(workOrders.orgId, world.orgId))
      ).filter((row) => row.unitId === firstUnit);
      const ids = new Set(orders.map((row) => row.id));
      const notes = (
        await db.select().from(workOrderNotes).where(eq(workOrderNotes.orgId, world.orgId))
      ).filter((row) => ids.has(row.workOrderId));
      privacyEvidence.switchCapture.after = JSON.stringify({ orders, notes });
    }
    for (const boundary of phaseBoundaries) {
      privacyEvidence.phases.push({
        turn: boundary.turn,
        kind: boundary.kind,
        frameStart: boundary.frameStart,
        modelStart: boundary.modelStart,
        persistedTurns: phasePersistedTurns(boundary.turns, persisted),
        officeMessages: offices
          .filter((row) => !boundary.officeIds.has(row.id))
          .map((row) => JSON.stringify(row)),
        socketFrames: privacyEvidence.socketFrames.slice(boundary.frameStart),
        modelInputs: privacyEvidence.modelInputs
          .slice(boundary.modelStart)
          .map((input) => input.body),
      });
    }
  }
  return {
    endReason,
    agentErrors,
    transcript,
    turns,
    callId: call.id,
    world,
    recognition: call.recognition,
    agentWorkOrders,
    saveLedger,
    workOrders: await db.select().from(workOrders).where(eq(workOrders.callId, call.id)),
    officeMessages: await db
      .select()
      .from(officeMessages)
      .where(eq(officeMessages.callId, call.id)),
    privacyEvidence,
    triage: triage ?? null,
    triageStatus: final?.triageStatus ?? "unknown",
    triageError: final?.triageError ?? null,
    handoffReason: final?.handoffReason ?? null,
    handoffData: final?.handoffData ?? null,
    noiseApplied: [...noiseApplied],
    interruptions,
    ...(env.answerHedge ? { answerRequests } : {}),
  };
}
