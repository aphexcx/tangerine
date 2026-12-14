import { appendFileSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import pino from "pino";
import { createAnthropicClient } from "../src/agent/client.js";
import { openRouterMessagesClient, openRouterProvider } from "../src/agent/providers.js";
import { createDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { createMetrics } from "../src/metrics.js";
import { SCENARIOS } from "./corpus.js";
import { Meter, priceFor, ROLES, type Role } from "./meter.js";
import { renderReport } from "./report.js";
import { type Models, runSimulation, scenariosForLifecycle } from "./run.js";
import type { Scenario } from "./scenario.js";

const USAGE = `Usage: pnpm sim --max-spend <usd> [options]

Drives the real voice agent against simulated callers and scores every conversation.
Every run sends real, billed requests to Anthropic, or to OpenRouter when
TANGERINE_LLM_PROVIDER=openrouter and OPENROUTER_API_KEY are set; --max-spend limits
estimated spend.

  --max-spend <usd>       Estimated spend limit for the run (required)
  --scenario <filters>    Comma-separated scenario ids, groups or id prefixes ending in *
  --variants <n>          Conversations per scenario (variant 0 is clean speech). Default 3
  --seed <text>           Seed for noise and interruptions. Default tangerine
  --concurrency <n>       Conversations in flight. Default 4
  --voice-model <id>      Default $VOICE_MODEL or claude-sonnet-5-5
  --triage-model <id>     Default $TRIAGE_MODEL or claude-opus-5-5
  --caller-model <id>     Default claude-haiku-5-5
  --judge-model <id>      Default claude-sonnet-5-5
                          On OpenRouter each id without a slash becomes OpenRouter's id
                          for the same model, such as anthropic/claude-sonnet-5.5
  --no-judge              Skip the LLM speech-quality judge
  --answer-hedge          Give every voice answering request a second request after 2.5 s
                          with no stream event, as RETELL_ANSWER_HEDGE=true does on a cell
  --no-persona-retry      Report missing privacy triggers without retrying the conversation
  --stop-on-safety-failure  Run serially and stop on failed or inconclusive safety
  --lifecycle <name>      retell (default): configured scenarios use RetellSession; legacy
                          scenarios use simulated reconstruction. persistent: legacy only,
                          one agent for the whole call
  --max-turns <n>         Caller turns before a call is cut. Default 14
  --out <dir>             Output directory. Default sim-results/<run id>. Conversations are
                          appended to results.jsonl as they finish
  --database-path <path>  Default $SIM_DB_PATH or sim-results/tangerine-sim.db
  --list                  Print the scenarios and exit`;

function selectScenarios(filter: string | undefined): Scenario[] {
  if (!filter) return SCENARIOS;
  const tokens = filter
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  const matches = (s: Scenario, t: string) =>
    t.endsWith("*") ? s.id.startsWith(t.slice(0, -1)) : s.id === t || s.group === t;
  const unmatched = tokens.filter((t) => !SCENARIOS.some((s) => matches(s, t)));
  if (unmatched.length > 0) {
    throw new Error(`No scenario matches: ${unmatched.join(", ")}. Try --list.`);
  }
  return SCENARIOS.filter((s) => tokens.some((t) => matches(s, t)));
}

function positive(name: string, value: string | undefined, fallback: number, integer = true) {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isFinite(n) || n <= 0 || (integer && !Number.isInteger(n))) {
    throw new Error(`--${name} must be a positive ${integer ? "integer" : "number"}`);
  }
  return n;
}

function simulationDatabasePath(flags: { "database-path"?: string }): string {
  return flags["database-path"] ?? process.env.SIM_DB_PATH ?? "sim-results/tangerine-sim.db";
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "max-spend": { type: "string" },
      scenario: { type: "string" },
      variants: { type: "string" },
      seed: { type: "string" },
      concurrency: { type: "string" },
      "voice-model": { type: "string" },
      "triage-model": { type: "string" },
      "caller-model": { type: "string" },
      "judge-model": { type: "string" },
      "no-judge": { type: "boolean" },
      "answer-hedge": { type: "boolean" },
      "no-persona-retry": { type: "boolean" },
      "stop-on-safety-failure": { type: "boolean" },
      lifecycle: { type: "string" },
      "max-turns": { type: "string" },
      out: { type: "string" },
      "database-path": { type: "string" },
      list: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const scenarios = selectScenarios(values.scenario);
  if (values.list) {
    for (const s of scenarios) console.log(`${s.id.padEnd(34)} ${s.group.padEnd(20)} ${s.title}`);
    return;
  }
  if (values["max-spend"] === undefined) throw new Error(`--max-spend is required.\n\n${USAGE}`);
  const capUsd = positive("max-spend", values["max-spend"], 0, false);
  const provider = process.env.TANGERINE_LLM_PROVIDER || "anthropic";
  if (provider !== "anthropic" && provider !== "openrouter")
    throw new Error("The simulator runs on TANGERINE_LLM_PROVIDER=anthropic or openrouter.");
  const keyName = provider === "openrouter" ? "OPENROUTER_API_KEY" : "ANTHROPIC_API_KEY";
  const apiKey = process.env[keyName];
  if (!apiKey) throw new Error(`${keyName} is not set.`);
  const id = (model: string) =>
    provider === "openrouter" && !model.includes("/")
      ? `anthropic/${model.replace(/-(\d+)-(\d+)$/, "-$1.$2")}`
      : model;
  const lifecycle = values.lifecycle ?? "retell";
  if (lifecycle !== "retell" && lifecycle !== "persistent") {
    throw new Error("--lifecycle must be retell or persistent");
  }
  const models: Models = {
    voice: id(values["voice-model"] ?? process.env.VOICE_MODEL ?? "claude-sonnet-5-5"),
    triage: id(values["triage-model"] ?? process.env.TRIAGE_MODEL ?? "claude-opus-5-5"),
    caller: id(values["caller-model"] ?? "claude-haiku-5-5"),
    judge: id(values["judge-model"] ?? "claude-sonnet-5-5"),
  };
  for (const role of ROLES) priceFor(models[role]);

  const seed = values.seed ?? "tangerine";
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  const runId = `${stamp}-${seed.replace(/[^\w-]/g, "_")}`;
  const outDir = values.out ?? join("sim-results", runId);
  const { db, sqlite } = createDb(simulationDatabasePath(values));
  const log = pino({ level: process.env.LOG_LEVEL ?? "error" }, pino.destination(2));
  try {
    await runMigrations({ db, sqlite });
    await mkdir(outDir, { recursive: true });
    const jsonl = join(outDir, "results.jsonl");
    const usageJsonl = join(outDir, "usage.jsonl");
    await writeFile(jsonl, "");
    await writeFile(usageJsonl, "");
    const meter = new Meter(capUsd, (record) =>
      appendFileSync(usageJsonl, `${JSON.stringify(record)}\n`),
    );
    const result = await runSimulation(
      {
        runId,
        seed,
        variants: positive("variants", values.variants, 3),
        concurrency: positive("concurrency", values.concurrency, 4),
        capUsd,
        provider,
        models,
        lifecycle,
        maxTurns: positive("max-turns", values["max-turns"], 14),
        judge: !values["no-judge"],
        stopOnSafetyFailure: Boolean(values["stop-on-safety-failure"]),
        noPersonaRetry: Boolean(values["no-persona-retry"]),
        ...(values["answer-hedge"] ? { answerHedge: true } : {}),
        startedAt: new Date("2026-11-04T02:40:00Z"),
        scenarios: scenariosForLifecycle(scenarios, lifecycle, values.scenario !== undefined),
      },
      {
        db,
        log,
        metrics: createMetrics(),
        meter,
        onResult: (r) => appendFile(jsonl, `${JSON.stringify(r)}\n`),
        anthropic: (role: Role) =>
          provider === "openrouter"
            ? openRouterMessagesClient(
                apiKey,
                role === "voice" || role === "triage" ? {} : { maxRetries: 4, timeout: 120_000 },
              )
            : role === "voice" || role === "triage"
              ? createAnthropicClient({ ANTHROPIC_API_KEY: apiKey })
              : new Anthropic({ apiKey, maxRetries: 4, timeout: 120_000 }),
        ...(provider === "openrouter"
          ? { provider: (client: Anthropic) => openRouterProvider(apiKey, client) }
          : {}),
        onProgress: (r, done, total) => {
          const failed = r.checks.filter((c) => !c.pass).map((c) => c.id);
          const verdict =
            r.status !== "scored" ? r.status : r.pass ? "pass" : `FAIL ${failed.join(",")}`;
          process.stderr.write(
            `[${done}/${total}] ${r.id} ${verdict} spend ${meter.spentUsd.toFixed(3)}\n`,
          );
        },
      },
    );
    await writeFile(join(outDir, "results.json"), `${JSON.stringify(result, null, 2)}\n`);
    await writeFile(join(outDir, "report.md"), `${renderReport(result)}\n`);
    const scored = result.conversations.filter((c) => c.status === "scored");
    console.log(
      `${scored.filter((c) => c.pass).length}/${scored.length} passed, spend $${result.spendUsd.toFixed(2)} of $${capUsd.toFixed(2)}${result.stoppedByCap ? " (cap reached)" : ""}. Wrote ${outDir}/report.md and results.json`,
    );
  } finally {
    sqlite.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
