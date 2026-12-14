import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli.js";
import { createDb } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";

let root: string;
let output: string;
let live: string;
let replica: string;
let outputDir: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "tangerine-restore-publication-"));
  outputDir = join(root, "output");
  mkdirSync(outputDir);
  output = join(outputDir, "restored.db");
  live = join(root, "live.db");
  replica = join(root, "replica.db");
  const { db, sqlite } = createDb(live);
  try {
    await runMigrations({ db, sqlite });
    sqlite.exec(
      "create table restore_marker (value text); insert into restore_marker values ('backup')",
    );
    sqlite.prepare("vacuum into ?").run(replica);
    sqlite.exec("update restore_marker set value = 'live'");
  } finally {
    sqlite.close();
  }

  writeFileSync(
    join(root, "litestream"),
    [
      "#!/bin/sh",
      "set -eu",
      'while [ "$1" != "-o" ]; do shift; done',
      'rm -f -- "$2"',
      `if [ "\${EMPTY_REPLICA:-}" = 1 ]; then`,
      '  touch "$2-journal" "$2-wal" "$2-shm"',
      "  echo 'no matching backup files available' >&2",
      "  exit 1",
      "fi",
      'cp -- "$RESTORE_REPLICA" "$2"',
      'if [ -f "$RESTORE_REPLICA-wal" ]; then cp -- "$RESTORE_REPLICA-wal" "$2-wal"; fi',
      `if [ -n "\${CONCURRENT_DESTINATION:-}" ]; then`,
      '  cp -- "$RESTORE_REPLICA" "$CONCURRENT_DESTINATION"',
      "fi",
      `if [ -n "\${CONCURRENT_SIDECAR:-}" ]; then`,
      '  touch "$CONCURRENT_SIDECAR"',
      "fi",
    ].join("\n"),
    { mode: 0o700 },
  );
  vi.stubEnv("TANGERINE_DB_PATH", live);
  vi.stubEnv("LITESTREAM_CONFIG", join(root, "litestream.yml"));
  vi.stubEnv("PATH", `${root}:${process.env.PATH ?? ""}`);
  vi.stubEnv("RESTORE_REPLICA", replica);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

async function restore(target = output, ...flags: string[]) {
  const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const code = await main([
      "backup",
      "restore",
      "--output",
      target,
      ...(flags.length ? flags : ["--yes"]),
    ]);
    return {
      code,
      stdout: out.mock.calls.map(([chunk]) => String(chunk)).join(""),
      stderr: err.mock.calls.map(([chunk]) => String(chunk)).join(""),
    };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

function restoreAudit() {
  const db = new DatabaseSync(live, { readOnly: true });
  try {
    return db
      .prepare(
        "select org_id, outcome, status_code, error_code from audit_log where operation_id = 'backup.restore'",
      )
      .all();
  } finally {
    db.close();
  }
}

function knownGoodDestination() {
  const db = new DatabaseSync(output);
  try {
    db.exec(
      "create table restore_marker (value text); insert into restore_marker values ('target')",
    );
  } finally {
    db.close();
  }
  chmodSync(output, 0o640);
  return readFileSync(output);
}

describe("backup restore publication", () => {
  it.each([true, false])(
    "preserves the destination on an empty replica (existing: %s)",
    async (existing) => {
      const before = existing ? knownGoodDestination() : null;
      vi.stubEnv("EMPTY_REPLICA", "1");

      const result = await restore();

      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(
        `restore into ${output} failed: litestream restore exited 1: no matching backup files available`,
      );
      expect(readdirSync(outputDir)).toEqual(existing ? ["restored.db"] : []);
      if (before) {
        expect(readFileSync(output).equals(before)).toBe(true);
        expect(statSync(output).mode & 0o777).toBe(0o640);
      }
    },
  );

  it.each([true, false])(
    "does not publish a failed validation (existing: %s)",
    async (existing) => {
      const before = existing ? knownGoodDestination() : null;
      const db = new DatabaseSync(replica);
      try {
        db.exec("drop trigger document_chunks_fts_update");
      } finally {
        db.close();
      }

      const result = await restore();

      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        problems: ["missing trigger(s): document_chunks_fts_update"],
      });
      expect(restoreAudit()).toEqual([
        {
          org_id: null,
          outcome: "error",
          status_code: 500,
          error_code: "restore_validation_failed",
        },
      ]);
      expect(readdirSync(outputDir)).toEqual(existing ? ["restored.db"] : []);
      if (before) {
        expect(readFileSync(output).equals(before)).toBe(true);
        expect(statSync(output).mode & 0o777).toBe(0o640);
      }
    },
  );

  it("publishes a standalone snapshot to an unused path", async () => {
    const db = new DatabaseSync(replica);
    try {
      db.exec("pragma journal_mode = wal; update restore_marker set value = 'backup-in-wal'");
      expect(statSync(`${replica}-wal`).size).toBeGreaterThan(0);
      const result = await restore();

      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: true });
      expect(readdirSync(outputDir)).toEqual(["restored.db"]);
      expect(statSync(output).mode & 0o777).toBe(0o600);
      expect(restoreAudit()).toEqual([
        { org_id: null, outcome: "ok", status_code: 200, error_code: null },
      ]);
      const restored = new DatabaseSync(output, { readOnly: true });
      try {
        expect(restored.prepare("select value from restore_marker").get()).toEqual({
          value: "backup-in-wal",
        });
      } finally {
        restored.close();
      }
    } finally {
      db.close();
    }
  });

  it("does not replace an idle SQLite connection's inode", async () => {
    const before = knownGoodDestination();
    const other = new DatabaseSync(output);
    try {
      const result = await restore();
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("name another --output");
      expect(readdirSync(outputDir)).toEqual(["restored.db"]);
      expect(other.prepare("select value from restore_marker").get()).toEqual({ value: "target" });
      expect(readFileSync(output).equals(before)).toBe(true);
      expect(statSync(output).mode & 0o777).toBe(0o640);
    } finally {
      other.close();
    }
  });

  it("does not replace a destination created while restoring", async () => {
    vi.stubEnv("CONCURRENT_DESTINATION", output);
    const result = await restore();
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("name another --output");
    expect(readdirSync(outputDir)).toEqual(["restored.db"]);
    expect(readFileSync(output).equals(readFileSync(replica))).toBe(true);
  });

  it.each(["-wal", "-shm", "-journal"])(
    "preserves an orphaned %s and leaves its database path absent",
    async (suffix) => {
      const sidecar = `${output}${suffix}`;
      writeFileSync(sidecar, "SQLite sidecar");
      const result = await restore();
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("SQLite");
      expect(readdirSync(outputDir)).toEqual([`restored.db${suffix}`]);
      expect(readFileSync(sidecar, "utf8")).toBe("SQLite sidecar");
    },
  );

  it("refuses the unused journal path of a different database", async () => {
    const before = knownGoodDestination();
    const result = await restore(`${output}-journal`);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("SQLite");
    expect(readdirSync(outputDir)).toEqual(["restored.db"]);
    expect(readFileSync(output).equals(before)).toBe(true);
  });

  it("does not publish alongside a sidecar created while restoring", async () => {
    vi.stubEnv("CONCURRENT_SIDECAR", `${output}-wal`);
    const result = await restore();
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("SQLite -wal sidecar");
    expect(readdirSync(outputDir)).toEqual(["restored.db-wal"]);
  });

  it("does not publish when the audit intent cannot be saved", async () => {
    const db = new DatabaseSync(live);
    try {
      db.exec("drop table audit_log");
    } finally {
      db.close();
    }
    const result = await restore();
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Could not record the operation before execution");
    expect(readdirSync(outputDir)).toEqual([]);
  });

  it("refuses an unsupported flag before publishing", async () => {
    const result = await restore(output, "--yes", "--all");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--all cannot page it");
    expect(readdirSync(outputDir)).toEqual([]);
  });

  it("refuses an empty --mode instead of dispatching a local restore", async () => {
    const result = await restore(output, "--yes", "--mode", "");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--mode must be "local" or "remote"');
    expect(readdirSync(outputDir)).toEqual([]);
  });

  it("refuses live aliases before SQLite can modify the source", async () => {
    const before = readFileSync(live);
    const mode = statSync(live).mode;
    linkSync(live, output);
    symlinkSync(live, join(outputDir, "linked.db"));
    for (const candidate of [live, output, join(outputDir, "linked.db")]) {
      const result = await restore(candidate);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("refusing to restore over the live database");
      expect(readFileSync(candidate).equals(before)).toBe(true);
      expect(statSync(candidate).mode).toBe(mode);
    }
  });

  it.each(["--yes", "--dry-run"])(
    "resolves live path components in filesystem order before opening SQLite (%s)",
    async (confirmation) => {
      const before = knownGoodDestination();
      const child = join(outputDir, "child");
      mkdirSync(child);
      symlinkSync(child, join(root, "hop"));
      vi.stubEnv("TANGERINE_DB_PATH", `${root}/hop/../restored.db`);

      const result = await restore(output, confirmation);

      expect(readFileSync(output).equals(before)).toBe(true);
      expect(statSync(output).mode & 0o777).toBe(0o640);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("refusing to restore over the live database");
    },
  );

  it.each(["--yes", "--dry-run"])(
    "does not create a missing live file named as the output (%s)",
    async (confirmation) => {
      rmSync(live);
      const before = readdirSync(root);
      const result = await restore(live, confirmation);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("refusing to restore over the live database");
      expect(readdirSync(root)).toEqual(before);
    },
  );

  it("does not follow a dangling live symlink to create the destination", async () => {
    rmSync(live);
    symlinkSync(output, live);
    const result = await restore();
    expect(result.code).toBe(3);
    expect(result.stderr).toContain(`no database file at ${live}`);
    expect(readdirSync(outputDir)).toEqual([]);
  });

  it("refuses a SQLite source URI before it can bypass the alias guard", async () => {
    const before = readFileSync(live);
    vi.stubEnv("TANGERINE_DB_PATH", pathToFileURL(live).href);
    const result = await restore(live);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("requires a live database file path");
    expect(readFileSync(live).equals(before)).toBe(true);
  });
});
