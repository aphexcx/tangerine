import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import { checkRestored, FTS_TRIGGERS, restoreAndCheck } from "../../src/db/restore-drill.js";
import { seedOrg } from "./db.js";

const dir = mkdtempSync(join(tmpdir(), "tangerine-drill-test-"));
const livePath = join(dir, "live.db");
const goodPath = join(dir, "good.db");
const emptyPath = join(dir, "empty.db");
const noTriggersPath = join(dir, "no-triggers.db");

beforeAll(async () => {
  const { db, sqlite } = createDb(livePath);
  await runMigrations({ db, sqlite });
  await seedOrg(db, { name: "Drill PM Co" });
  sqlite.close();
  copyFileSync(livePath, goodPath);
  copyFileSync(livePath, emptyPath);
  const emptied = createDb(emptyPath);
  await emptied.db.run(sql`delete from properties`);
  emptied.sqlite.close();
  copyFileSync(livePath, noTriggersPath);
  const stripped = createDb(noTriggersPath);
  await stripped.db.run(sql`drop trigger document_chunks_fts_delete`);
  stripped.sqlite.close();
});

afterEach(() => vi.unstubAllEnvs());

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("restore drill", () => {
  it("passes a restore that kept its rows, and reports what it checked", () => {
    const report = checkRestored(livePath, goodPath);
    expect(report.problems).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.details).toEqual([
      "integrity_check: ok",
      "foreign_key_check: clean",
      "fts triggers: present",
    ]);
    expect(report.counts.properties).toEqual([1, 1]);
  });

  it("fails a restore whose rows are gone, which is what a misplaced replica looks like", () => {
    const report = checkRestored(livePath, emptyPath);
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual(["properties: live has 1 row(s), the restore has none"]);
    expect(report.counts.properties).toEqual([1, 0]);
  });

  it("passes a restore that lags the live database by some rows", async () => {
    const aheadPath = join(dir, "ahead.db");
    copyFileSync(livePath, aheadPath);
    const ahead = createDb(aheadPath);
    await seedOrg(ahead.db, { name: "Later PM Co", phoneNumber: null });
    ahead.sqlite.close();
    const report = checkRestored(aheadPath, goodPath);
    expect(report.problems).toEqual([]);
    expect(report.counts.properties).toEqual([2, 1]);
  });

  it("reports the restore's own error output when litestream fails", () => {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const fake = join(bin, "litestream");
    writeFileSync(fake, "#!/bin/sh\necho 'no generations found for replica' >&2\nexit 1\n");
    chmodSync(fake, 0o755);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
    expect(() =>
      restoreAndCheck({
        configPath: join(dir, "litestream.yml"),
        livePath,
        outputPath: join(dir, "restored.db"),
      }),
    ).toThrow("litestream restore exited 1: no generations found for replica");
  });

  it("fails a restore that kept the index but lost a trigger", () => {
    const report = checkRestored(livePath, noTriggersPath);
    expect(report.ok).toBe(false);
    expect(report.problems).toContain("missing trigger(s): document_chunks_fts_delete");
  });

  it("does not ask for search triggers in a restore that predates the search index", () => {
    const beforeSearchPath = join(dir, "before-search.db");
    copyFileSync(livePath, beforeSearchPath);
    const beforeSearch = new DatabaseSync(beforeSearchPath);
    for (const trigger of FTS_TRIGGERS) beforeSearch.exec(`drop trigger ${trigger}`);
    beforeSearch.exec("drop table document_chunks_fts");
    beforeSearch.close();
    const report = checkRestored(livePath, beforeSearchPath);
    expect(report.problems).toEqual([]);
    expect(report.details).toEqual(["integrity_check: ok", "foreign_key_check: clean"]);
  });

  it("exits 1 from the command line on a mismatch and leaves the live file as it was", () => {
    const bin = join(dir, "drill-bin");
    mkdirSync(bin, { recursive: true });
    const fake = join(bin, "litestream");
    writeFileSync(
      fake,
      `#!/bin/sh\nwhile [ "$1" != "-o" ]; do shift; done\ncp "${emptyPath}" "$2"\n`,
    );
    chmodSync(fake, 0o755);
    const before = readFileSync(livePath);
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", join("src", "db", "restore-drill.ts")],
      {
        env: {
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          TANGERINE_DB_PATH: livePath,
          LITESTREAM_CONFIG: join(dir, "litestream.yml"),
        },
        encoding: "utf8",
      },
    );
    expect(result.stderr).toContain("FAIL properties: live has 1 row(s), the restore has none");
    expect(result.status).toBe(1);
    expect(readFileSync(livePath).equals(before)).toBe(true);
  });
});

describe("restore drill pragma checks", () => {
  it("fails a restore whose foreign keys no longer resolve", () => {
    const orphanedPath = join(dir, "orphaned.db");
    copyFileSync(livePath, orphanedPath);
    const orphaned = new DatabaseSync(orphanedPath);
    orphaned.exec("pragma foreign_keys = off; delete from organizations;");
    orphaned.close();
    const report = checkRestored(livePath, orphanedPath);
    expect(report.ok).toBe(false);
    expect(report.problems.filter((p) => p.startsWith("foreign_key_check"))).toEqual([
      "foreign_key_check found 2 violation(s)",
    ]);
    expect(report.details).not.toContain("foreign_key_check: clean");
  });

  it("fails a restore whose index no longer matches its table", () => {
    const corruptPath = join(dir, "corrupt.db");
    copyFileSync(livePath, corruptPath);
    const corrupt = new DatabaseSync(corruptPath, { defensive: false });
    corrupt.exec(`
      create table drill_probe(a, b);
      insert into drill_probe values (1, 2);
      create index drill_probe_a on drill_probe(a);
      pragma writable_schema = on;
      update sqlite_master set sql = 'CREATE INDEX drill_probe_a ON drill_probe(b)' where name = 'drill_probe_a';
      pragma writable_schema = off;
    `);
    corrupt.close();
    const report = checkRestored(livePath, corruptPath);
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual([
      "integrity_check reported row 1 missing from index drill_probe_a",
    ]);
    expect(report.details).toEqual(["foreign_key_check: clean", "fts triggers: present"]);
  });
});
