import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { loadDatabasePath } from "../config.js";

export const DRILL_TABLES = [
  "properties",
  "residents",
  "resident_phones",
  "calls",
  "call_turns",
  "document_chunks",
  "work_orders",
] as const;

export const FTS_TRIGGERS = [
  "document_chunks_fts_insert",
  "document_chunks_fts_update",
  "document_chunks_fts_delete",
] as const;

export type DrillReport = {
  ok: boolean;
  problems: string[];
  counts: Record<string, [number, number]>;
  details: string[];
};

const DEFAULT_LITESTREAM_CONFIG = "/etc/litestream.yml";

export function litestreamSettings(env: {
  LITESTREAM_CONFIG?: string | undefined;
  LITESTREAM_S3_BUCKET?: string | undefined;
}): { configured: boolean; configPath: string } {
  const config = env.LITESTREAM_CONFIG?.trim() ?? "";
  return {
    configured: Boolean(config) || Boolean(env.LITESTREAM_S3_BUCKET?.trim()),
    configPath: config || DEFAULT_LITESTREAM_CONFIG,
  };
}

function countRows(db: DatabaseSync, table: string): number {
  const row = db.prepare(`select count(*) as n from "${table}"`).get() as { n: number };
  return Number(row.n);
}

export function checkRestored(livePath: string, restoredPath: string): DrillReport {
  const problems: string[] = [];
  const details: string[] = [];
  const counts: Record<string, [number, number]> = {};
  const restored = new DatabaseSync(restoredPath, { readOnly: true });

  try {
    const integrity = restored.prepare("pragma integrity_check").all() as {
      integrity_check: string;
    }[];
    const verdicts = integrity.map((row) => String(row.integrity_check));
    if (verdicts.length !== 1 || verdicts[0] !== "ok") {
      problems.push(`integrity_check reported ${verdicts.join("; ") || "no rows"}`);
    } else {
      details.push("integrity_check: ok");
    }

    const brokenKeys = restored.prepare("pragma foreign_key_check").all();
    if (brokenKeys.length > 0)
      problems.push(`foreign_key_check found ${brokenKeys.length} violation(s)`);
    else details.push("foreign_key_check: clean");

    const objects = restored
      .prepare("select name from sqlite_master where type in ('table', 'trigger')")
      .all() as { name: string }[];
    const names = new Set(objects.map((row) => row.name));
    if (names.has("document_chunks_fts")) {
      const missing = FTS_TRIGGERS.filter((trigger) => !names.has(trigger));
      if (missing.length > 0) problems.push(`missing trigger(s): ${missing.join(", ")}`);
      else details.push("fts triggers: present");
    }

    const live = new DatabaseSync(livePath, { readOnly: true });
    try {
      for (const table of DRILL_TABLES) {
        const before = countRows(live, table);
        const after = countRows(restored, table);
        counts[table] = [before, after];
        if (before > 0 && after === 0) {
          problems.push(`${table}: live has ${before} row(s), the restore has none`);
        }
      }
    } finally {
      live.close();
    }
  } finally {
    restored.close();
  }

  return { ok: problems.length === 0, problems, counts, details };
}

export function restoreAndCheck(options: {
  configPath: string;
  livePath: string;
  outputPath: string;
}): DrillReport {
  const restore = spawnSync(
    "litestream",
    [
      "restore",
      "-config",
      options.configPath,
      "-force",
      "-integrity-check",
      "full",
      "-o",
      options.outputPath,
      options.livePath,
    ],
    { encoding: "utf8" },
  );
  if (restore.error) throw restore.error;
  if (restore.status !== 0) {
    throw new Error(`litestream restore exited ${restore.status}: ${restore.stderr.trim()}`);
  }
  return checkRestored(options.livePath, options.outputPath);
}

function main(): void {
  const livePath = loadDatabasePath();
  const settings = litestreamSettings(process.env);
  // The image's template is only readable when replication is on: without these, Litestream
  // expands an empty bucket and fails with its own message.
  if (!settings.configured) {
    throw new Error(
      "replication is not configured: set LITESTREAM_S3_BUCKET, or LITESTREAM_CONFIG for a replica that is not S3",
    );
  }
  const dir = mkdtempSync(join(tmpdir(), "tangerine-drill-"));
  const outputPath = join(dir, "restored.db");
  try {
    const report = restoreAndCheck({
      configPath: settings.configPath,
      livePath,
      outputPath,
    });
    for (const line of report.details) console.log(line);
    for (const [table, [live, restored]] of Object.entries(report.counts)) {
      console.log(`${table}: live ${live}, restored ${restored}`);
    }
    if (!report.ok) {
      for (const problem of report.problems) console.error(`FAIL ${problem}`);
      process.exitCode = 1;
      return;
    }
    console.log(`restore drill passed: ${livePath} is recoverable from ${settings.configPath}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Resolved because `argv[1]` can be relative or a symlink when the drill is launched by a tool. */
const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(`restore drill failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
