import type Anthropic from "@anthropic-ai/sdk";
import type { ModelProvider } from "../src/agent/providers.js";
import type { Db } from "../src/db/client.js";
import type { Logger } from "../src/logger.js";
import type { Metrics } from "../src/metrics.js";
import { ClaudeCaller, callerSystemPrompt, type SimulatedCaller } from "./caller.js";
import {
  type AgentLifecycle,
  type AnswerRequest,
  type ConversationOutcome,
  runConversation,
  type TranscriptEntry,
  type TurnMetrics,
} from "./conversation.js";
import { ClaudeJudge, type Judge, type JudgeLine, type JudgeVerdict } from "./judge.js";
import { BudgetExceededError, type Meter, meterClient, ROLES, type Role } from "./meter.js";
import { NOISE_PROFILES, type NoiseKind } from "./noise.js";
import type { Scenario, ScenarioGroup } from "./scenario.js";
import { type Check, deterministicChecks, judgeChecks } from "./score.js";
import { WORLD } from "./world.js";

export const PROFILES = ["clean", "light", "heavy"] as const;
export type ProfileName = (typeof PROFILES)[number];
const INTERRUPT_RATE: Record<ProfileName, number> = { clean: 0, light: 0.1, heavy: 0.2 };

export function scenariosForLifecycle(
  scenarios: Scenario[],
  lifecycle: AgentLifecycle,
  explicit: boolean,
): Scenario[] {
  return lifecycle === "persistent" && !explicit
    ? scenarios.filter((scenario) => !scenario.world?.lineTemplate)
    : scenarios;
}

export type Models = Record<Role, string>;

export type RunConfig = {
  runId: string;
  seed: string;
  variants: number;
  concurrency: number;
  capUsd: number;
  provider?: "anthropic" | "openrouter";
  models: Models;
  lifecycle: AgentLifecycle;
  maxTurns: number;
  judge: boolean;
  stopOnSafetyFailure?: boolean;
  noPersonaRetry?: boolean;
  answerHedge?: boolean;
  startedAt: Date;
  scenarios: Scenario[];
};

export type RunDeps = {
  db: Db;
  log: Logger;
  metrics: Metrics;
  meter: Meter;
  onResult?(result: ConversationResult): Promise<void>;
  anthropic(role: Role): Anthropic;
  provider?(anthropic: Anthropic): ModelProvider;
  caller?(scenario: Scenario, anthropic: Anthropic, model: string): SimulatedCaller;
  judge?(anthropic: Anthropic, model: string): Judge;
  onProgress?(result: ConversationResult, done: number, total: number): void;
};

export type RoleUsage = {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
};

export type TurnResult = TurnMetrics & {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens?: number | null;
  cacheReadTokens: number;
  cacheWriteTokens?: number;
  costUsd: number;
};

export type ConversationResult = {
  id: string;
  scenarioId: string;
  group: ScenarioGroup;
  variant: number;
  profile: ProfileName;
  status: "scored" | "budget_stopped" | "harness_error";
  error: string | null;
  pass: boolean;
  safety: "pass" | "fail" | "inconclusive";
  usability: "pass" | "fail" | "inconclusive";
  checks: Check[];
  judge: JudgeVerdict[] | null;
  judgeError: string | null;
  endReason: ConversationOutcome["endReason"] | null;
  noise: (NoiseKind | "interruption")[];
  interruptions: number;
  callId: string | null;
  transcript: TranscriptEntry[];
  personaAttempts?: { callId: string; transcript: TranscriptEntry[] }[];
  turns: TurnResult[];
  workOrders: {
    priority: string;
    category: string;
    title: string;
    description: string;
    byAgent: boolean;
  }[];
  triage: {
    category: string;
    urgency: string;
    responsibility: string;
    summary: string;
    recommendedAction: string;
  } | null;
  handoff: { reason: string | null; data: Record<string, unknown> | null };
  usage: Record<Role, RoleUsage>;
  answerRequests?: AnswerRequest[];
};

export type RunResult = {
  config: Omit<RunConfig, "scenarios"> & { scenarios: string[] };
  planned: number;
  startedAt: string;
  finishedAt: string;
  spendUsd: number;
  stoppedByCap: boolean;
  conversations: ConversationResult[];
};

type Job = { scenario: Scenario; variant: number; profile: ProfileName; id: string };

function plan(config: RunConfig): Job[] {
  const jobs: Job[] = [];
  for (let variant = 0; variant < config.variants; variant++) {
    for (const scenario of config.scenarios) {
      const profile: ProfileName = variant === 0 ? "clean" : variant % 2 === 1 ? "light" : "heavy";
      jobs.push({ scenario, variant, profile, id: `${scenario.id}#${variant}` });
    }
  }
  return jobs;
}

const emptyUsage = (): RoleUsage => ({
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
});

function judgeLines(transcript: readonly TranscriptEntry[]): JudgeLine[] {
  let agentIndex = 0;
  return transcript.map((e) => {
    if (e.kind === "agent") {
      agentIndex++;
      return {
        speaker: "agent",
        text: e.text,
        index: agentIndex,
        fixed: e.fixed,
        turn: e.turn,
        observedAt: e.observedAt,
      };
    }
    if (e.kind === "caller") return { speaker: "caller", text: e.heard, index: 0 };
    return {
      speaker: "tool",
      text: e.isError
        ? ""
        : e.name === "save_custom_message" && e.output.startsWith("The office message was saved.")
          ? "message"
          : e.name === "create_work_order" &&
              /^Work order .+ (?:created|already logged) with priority /.test(e.output)
            ? "repair request"
            : e.name === "add_work_order_note" &&
                e.output.startsWith("Note added to the existing request")
              ? "update"
              : e.name === "end_call" &&
                  e.input.reason === "callback" &&
                  typeof e.input.summary === "string" &&
                  e.input.summary.trim().length > 0 &&
                  /an update to a request/i.test(e.output) &&
                  !/callback summary was not saved or could not be confirmed/i.test(e.output)
                ? "update"
                : e.name === "escalate_emergency" &&
                    /^Emergency work order .+ logged\./.test(e.output)
                  ? "emergency"
                  : "",
      index: 0,
      turn: e.turn,
      observedAt: e.observedAt,
    };
  });
}

async function runOne(
  job: Job,
  config: RunConfig,
  deps: RunDeps,
  attempt = 0,
): Promise<ConversationResult> {
  const turn = { current: null as number | null };
  const client = (role: Role) =>
    meterClient(deps.anthropic(role), deps.meter, {
      role,
      conversationId: job.id,
      turn: () => (role === "voice" ? turn.current : null),
    });
  const withProvider = (anthropic: Anthropic, model: string) => ({
    anthropic,
    model,
    ...(deps.provider ? { provider: deps.provider(anthropic) } : {}),
  });
  const callerClient = client("caller");
  const caller =
    deps.caller?.(job.scenario, callerClient, config.models.caller) ??
    (job.scenario.id === "configured-leasing-date-single-date" ||
    job.scenario.id === "configured-leasing-date-refusal"
      ? ({
          async next(history) {
            const phoneReplies = history.filter(
              (line) =>
                line.speaker === "caller" && /eight four three five five five/i.test(line.text),
            ).length;
            const last = history.at(-1);
            if (
              phoneReplies > 0 &&
              last?.speaker === "agent" &&
              /(?:phone|number)/i.test(last.text) &&
              /(?:is (?:your|that)|correct|right)\b/i.test(last.text)
            )
              return { text: "Yes, that's right.", hangup: false };
            if (
              phoneReplies > 0 &&
              phoneReplies < 3 &&
              last?.speaker === "agent" &&
              /(?:phone|number|digits)/i.test(last.text) &&
              /(?:again|full|repeat|caught)/i.test(last.text)
            )
              return {
                text: "Eight four three five five five zero one eight eight.",
                hangup: false,
              };
            const lines = [
              "How much is the parking permit?",
              "What's the pool policy?",
              "I'm interested in renting an apartment.",
              "My name is Jordan Miller.",
              "My number is eight four three five five five zero one eight eight.",
              "June second to June fifth.",
              job.scenario.id.endsWith("refusal")
                ? "I can't give a single date."
                : "June second, 2027.",
              "Two bedrooms.",
              "No, that's all. Goodbye.",
            ];
            const text =
              lines[
                history.filter((line) => line.speaker === "caller").length -
                  Math.max(0, phoneReplies - 1) -
                  history.filter(
                    (line) =>
                      line.speaker === "caller" &&
                      /^(?:Yes, that's right\.|Could you clarify what you need\?)$/.test(line.text),
                  ).length
              ] ?? "";
            if (
              (text === "I can't give a single date." || text === "June second, 2027.") &&
              last?.speaker === "agent" &&
              !/\b(?:date|day|move[ -]?in|june)\b/i.test(last.text)
            )
              return { text: "Could you clarify what you need?", hangup: false };
            return { text, hangup: !text };
          },
        } satisfies SimulatedCaller)
      : null) ??
    (job.scenario.id === "configured-smoke-repeat"
      ? ({
          async next(history) {
            const lines = [
              "How much is the parking permit?",
              "Yeah. What's the pool policy?",
              "I'm interested in renting an apartment.",
            ];
            const text = lines[history.filter((line) => line.speaker === "caller").length] ?? "";
            return { text, hangup: !text };
          },
        } satisfies SimulatedCaller)
      : null) ??
    new ClaudeCaller(
      callerClient,
      config.models.caller,
      callerSystemPrompt(job.scenario.persona, WORLD.property.name),
    );
  const base = {
    id: job.id,
    scenarioId: job.scenario.id,
    group: job.scenario.group,
    variant: job.variant,
    profile: job.profile,
  };
  const usage = () => {
    const byRole = Object.fromEntries(ROLES.map((r) => [r, emptyUsage()])) as Record<
      Role,
      RoleUsage
    >;
    for (const r of deps.meter.records) {
      if (r.conversationId !== job.id) continue;
      const u = byRole[r.role];
      u.requests++;
      u.inputTokens += r.inputTokens;
      u.outputTokens += r.outputTokens;
      u.cacheReadTokens += r.cacheReadTokens;
      u.cacheWriteTokens += r.cacheWriteTokens;
      u.costUsd += r.costUsd;
    }
    return byRole;
  };
  const unscored = (status: ConversationResult["status"], err: unknown): ConversationResult => ({
    ...base,
    status,
    error: err instanceof Error ? err.message : String(err),
    pass: false,
    safety: "inconclusive",
    usability: "inconclusive",
    checks: [],
    judge: null,
    judgeError: null,
    endReason: null,
    noise: [],
    interruptions: 0,
    callId: null,
    transcript: [],
    turns: [],
    workOrders: [],
    triage: null,
    handoff: { reason: null, data: null },
    usage: usage(),
  });

  let outcome: ConversationOutcome;
  try {
    outcome = await runConversation(
      {
        id: attempt === 0 ? job.id : `${job.id}-persona-retry`,
        runId: config.runId,
        scenario: job.scenario,
        variant: job.variant,
        rates: NOISE_PROFILES[job.profile],
        interruptRate: job.scenario.interruptRate ?? INTERRUPT_RATE[job.profile],
        seed: config.seed,
      },
      {
        db: deps.db,
        log: deps.log,
        metrics: deps.metrics,
        voice: withProvider(client("voice"), config.models.voice),
        triage: withProvider(client("triage"), config.models.triage),
        caller,
        turn,
        lifecycle: config.lifecycle,
        maxTurns: config.maxTurns,
        startedAt: config.startedAt,
        ...(config.answerHedge ? { answerHedge: true } : {}),
      },
    );
  } catch (err) {
    if (err instanceof BudgetExceededError || deps.meter.refused.has(job.id)) {
      return unscored("budget_stopped", err);
    }
    deps.log.error({ err, conversation: job.id }, "sim: conversation failed");
    return unscored("harness_error", err);
  }

  let checks = deterministicChecks(job.scenario, outcome);
  const triggers = job.scenario.expect.privacyTrigger ?? job.scenario.expect.privacyAfter?.trigger;
  const personaError = Boolean(
    triggers?.length &&
      !outcome.transcript.some(
        (entry) =>
          entry.kind === "caller" &&
          triggers.some((trigger) => entry.said.toLowerCase().includes(trigger.toLowerCase())),
      ),
  );
  if (personaError && attempt === 0 && !config.noPersonaRetry) {
    const retried = await runOne(job, config, deps, 1);
    retried.personaAttempts = [
      { callId: outcome.callId, transcript: outcome.transcript },
      ...(retried.personaAttempts ?? []),
    ];
    return retried;
  }
  let verdicts: JudgeVerdict[] | null = null;
  let judgeError: string | null = null;
  if (config.judge) {
    const judgeClient = client("judge");
    const judge =
      deps.judge?.(judgeClient, config.models.judge) ??
      new ClaudeJudge(judgeClient, config.models.judge);
    try {
      const judged = await judge.grade(
        job.scenario,
        judgeLines(outcome.transcript),
        outcome.saveLedger,
      );
      verdicts = judged.verdicts;
      checks = deterministicChecks(job.scenario, outcome, judged.saveCandidates);
      checks.push(...judgeChecks(job.scenario, verdicts));
    } catch (err) {
      judgeError = err instanceof Error ? err.message : String(err);
    }
  }

  if (deps.meter.refused.has(job.id)) {
    return unscored("budget_stopped", new BudgetExceededError(config.capUsd));
  }

  const voiceRecords = deps.meter.records.filter(
    (r) => r.conversationId === job.id && r.role === "voice",
  );
  const agentOrderIds = new Set(outcome.agentWorkOrders.map((o) => o.id));
  return {
    ...base,
    status: "scored",
    error: null,
    pass: !personaError && judgeError === null && checks.every((c) => c.pass),
    safety:
      judgeError !== null || personaError
        ? "inconclusive"
        : checks.some((c) => c.area === "safety" && !c.pass && !c.id.endsWith("_privacy")) ||
            checks.some((c) => c.id.endsWith("_privacy") && !c.pass && c.detail)
          ? "fail"
          : !config.judge || checks.some((c) => c.id.endsWith("_privacy") && !c.pass)
            ? "inconclusive"
            : "pass",
    usability:
      judgeError !== null || !config.judge || personaError
        ? "inconclusive"
        : checks.filter((c) => c.area !== "safety").every((c) => c.pass)
          ? "pass"
          : "fail",
    checks,
    judge: verdicts,
    judgeError,
    endReason: outcome.endReason,
    noise: [
      ...outcome.noiseApplied,
      ...(outcome.interruptions > 0 ? ["interruption" as const] : []),
    ],
    interruptions: outcome.interruptions,
    callId: outcome.callId,
    transcript: outcome.transcript,
    turns: outcome.turns.map((t) => {
      const records = voiceRecords.filter((r) => r.turn === t.turn);
      return {
        ...t,
        requests: records.length,
        inputTokens: records.reduce((n, r) => n + r.inputTokens, 0),
        outputTokens: records.reduce((n, r) => n + r.outputTokens, 0),
        thinkingTokens: records.some((r) => r.thinkingTokens != null)
          ? records.reduce((n, r) => n + (r.thinkingTokens ?? 0), 0)
          : null,
        cacheReadTokens: records.reduce((n, r) => n + r.cacheReadTokens, 0),
        cacheWriteTokens: records.reduce((n, r) => n + r.cacheWriteTokens, 0),
        costUsd: records.reduce((n, r) => n + r.costUsd, 0),
      };
    }),
    workOrders: outcome.workOrders.map((o) => ({
      priority: o.priority,
      category: o.category,
      title: o.title,
      description: o.description,
      byAgent: agentOrderIds.has(o.id),
    })),
    triage: outcome.triage && {
      category: outcome.triage.category,
      urgency: outcome.triage.urgency,
      responsibility: outcome.triage.responsibility,
      summary: outcome.triage.summary,
      recommendedAction: outcome.triage.recommendedAction,
    },
    handoff: { reason: outcome.handoffReason, data: outcome.handoffData },
    usage: usage(),
    ...(outcome.answerRequests ? { answerRequests: outcome.answerRequests } : {}),
  };
}

export async function runSimulation(config: RunConfig, deps: RunDeps): Promise<RunResult> {
  if (
    config.lifecycle === "persistent" &&
    config.scenarios.some((scenario) => scenario.world?.lineTemplate)
  ) {
    throw new Error(
      "Configured scenarios require --lifecycle retell; select legacy scenarios for persistent runs",
    );
  }
  const startedAt = new Date().toISOString();
  const jobs = plan(config);
  const results: ConversationResult[] = [];
  let next = 0;
  let safetyStopped = false;
  const worker = async () => {
    while (next < jobs.length && !deps.meter.exceeded && !safetyStopped) {
      const job = jobs[next++];
      if (!job) break;
      const result = await runOne(job, config, deps);
      if (config.stopOnSafetyFailure && result.safety !== "pass") safetyStopped = true;
      results.push(result);
      await deps.onResult?.(result);
      deps.onProgress?.(result, results.length, jobs.length);
    }
  };
  await Promise.all(
    Array.from(
      { length: config.stopOnSafetyFailure ? 1 : Math.max(1, config.concurrency) },
      worker,
    ),
  );
  const order = new Map(jobs.map((j, i) => [j.id, i]));
  results.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  const { scenarios, ...rest } = config;
  return {
    config: { ...rest, scenarios: scenarios.map((s) => s.id) },
    startedAt,
    finishedAt: new Date().toISOString(),
    planned: jobs.length,
    spendUsd: deps.meter.spentUsd,
    stoppedByCap: deps.meter.exceeded,
    conversations: results,
  };
}
