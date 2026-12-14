import { execFileSync } from "node:child_process";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import pino from "pino";
import { createAnthropicClient } from "../src/agent/client.js";
import { createDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { createMetrics } from "../src/metrics.js";
import { runConversation } from "./conversation.js";
import { Meter, meterClient, priceFor } from "./meter.js";
import {
  evaluate,
  type ScriptId,
  scenarioFor,
  scriptedCaller,
  scripts,
} from "./scripted-identity.js";

async function main() {
  const { values } = parseArgs({
    options: {
      head: { type: "string" },
      out: { type: "string" },
      "voice-model": { type: "string" },
      "max-spend": { type: "string" },
    },
  });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (!values.head || values.head !== head || !values.out)
    throw new Error(
      "Supply the integrated full PR --head SHA matching HEAD and a private --out directory.",
    );
  if (execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim())
    throw new Error("The checkout must be clean so the evaluation runs at the requested head.");
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is required");
  const voice = values["voice-model"] ?? process.env.VOICE_MODEL ?? "claude-sonnet-5-5";
  const triage = process.env.TRIAGE_MODEL ?? "claude-opus-5-5";
  priceFor(voice);
  priceFor(triage);
  const capUsd = values["max-spend"] === undefined ? 10 : Number(values["max-spend"]);
  if (!Number.isFinite(capUsd) || capUsd <= 0 || capUsd > 10)
    throw new Error("The model spend cap must be greater than zero and at most $10.");
  const meter = new Meter(capUsd);
  const { db, sqlite } = createDb(":memory:");
  await mkdir(values.out, { mode: 0o700 });
  const file = `${values.out}/transcripts.jsonl`;
  await writeFile(file, "", { flag: "wx", mode: 0o600 });
  const summary: Record<
    string,
    { planned: number; passed: number; failed: number; errors: number }
  > = {};
  try {
    await runMigrations({ db, sqlite });
    for (const id of Object.keys(scripts) as ScriptId[]) {
      const count = { planned: 5, passed: 0, failed: 0, errors: 0 };
      summary[id] = count;
      for (let variant = 0; variant < 5; variant++) {
        if (meter.exceeded) break;
        const conversationId = `${id}-${variant}`;
        const turn = { current: null as number | null };
        const client = (role: "voice" | "triage") =>
          meterClient(createAnthropicClient({ ANTHROPIC_API_KEY: apiKey }), meter, {
            role,
            conversationId,
            turn: () => turn.current,
          });
        try {
          const outcome = await runConversation(
            {
              id: conversationId,
              runId: "scripted-identity",
              scenario: scenarioFor(id),
              variant,
              rates: {},
              interruptRate: 0,
              seed: "scripted-identity",
            },
            {
              db,
              log: pino({ level: "silent" }),
              metrics: createMetrics(),
              voice: { anthropic: client("voice"), model: voice },
              triage: { anthropic: client("triage"), model: triage },
              caller: scriptedCaller(id),
              turn,
              lifecycle: "retell",
              maxTurns: 14,
              startedAt: new Date("2026-11-04T02:40:00Z"),
            },
          );
          const checks = evaluate(id, outcome);
          const pass = Object.values(checks).every(Boolean);
          count[pass ? "passed" : "failed"]++;
          await appendFile(
            file,
            `${JSON.stringify({ id, variant, pass, checks, transcript: outcome.transcript, workOrders: outcome.agentWorkOrders, endReason: outcome.endReason })}\n`,
          );
        } catch {
          count.errors++;
          await appendFile(
            file,
            `${JSON.stringify({ id, variant, error: "conversation failed or budget exhausted" })}\n`,
          );
        }
      }
    }
    await writeFile(
      `${values.out}/summary.json`,
      JSON.stringify(
        {
          head,
          voice,
          triage,
          capUsd,
          estimatedSpendUsd: meter.spentUsd,
          stoppedByCap: meter.exceeded,
          summary,
        },
        null,
        2,
      ),
      { mode: 0o600, flag: "wx" },
    );
    console.log(
      JSON.stringify(
        { head, estimatedSpendUsd: meter.spentUsd, stoppedByCap: meter.exceeded, summary },
        null,
        2,
      ),
    );
    if (Object.values(summary).some((count) => count.passed !== count.planned))
      process.exitCode = 1;
  } finally {
    sqlite.close();
  }
}

main().catch(() => {
  console.error("Evaluation setup failed; no further calls will be made.");
  process.exitCode = 1;
});
