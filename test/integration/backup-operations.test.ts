import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readCredentialFile } from "../../src/cli/credential-file.js";
import { main } from "../../src/cli.js";
import { migrationTags } from "../../src/db/migrate.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());

const ENV = {
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "http://localhost:3000",
  TANGERINE_DB_PATH: TEST_DATABASE_PATH,
  ANTHROPIC_API_KEY: "test",
};

beforeEach(async () => {
  await truncateAll(db);
  for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
  vi.stubEnv("LITESTREAM_CONFIG", undefined);
  vi.stubEnv("LITESTREAM_S3_BUCKET", undefined);
});
afterEach(() => vi.unstubAllEnvs());

async function run(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const capture = (sink: string[]) =>
    ((chunk: string | Uint8Array) => {
      sink.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capture(out));
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(capture(err));
  try {
    const code = await main(argv);
    return { code, stdout: out.join(""), stderr: err.join("") };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

describe("backup status", () => {
  it("reports the live file, its size, the replication settings and the schema version", async () => {
    const result = await run(["backup", "status"]);
    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout);
    expect(body).toEqual({
      databasePath: TEST_DATABASE_PATH,
      sizeBytes: expect.any(Number),
      replicationConfigured: false,
      configPath: "/etc/litestream.yml",
      schemaVersion: migrationTags().at(-1),
    });
    expect(body.sizeBytes).toBeGreaterThan(0);
  });

  it("turns replication on when a bucket or a config file is set", async () => {
    vi.stubEnv("LITESTREAM_S3_BUCKET", "test-replica");
    const bucket = JSON.parse((await run(["backup", "status"])).stdout);
    expect(bucket.replicationConfigured).toBe(true);
    expect(bucket.configPath).toBe("/etc/litestream.yml");

    vi.stubEnv("LITESTREAM_CONFIG", "/etc/tangerine/litestream.yml");
    const file = JSON.parse((await run(["backup", "status"])).stdout);
    expect(file.replicationConfigured).toBe(true);
    expect(file.configPath).toBe("/etc/tangerine/litestream.yml");
  });
});

describe("migrate status", () => {
  it("agrees with the journal on a migrated database", async () => {
    const result = await run(["migrate", "status"]);
    expect(result.code).toBe(0);
    const journal = migrationTags().length;
    expect(JSON.parse(result.stdout)).toEqual({ applied: journal, journal, agree: true });
  });

  it("reports a store that has never been migrated instead of failing on it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tangerine-fresh-"));
    try {
      const status = await run(["--data-dir", dir, "migrate", "status"]);
      expect(status.code).toBe(0);
      expect(JSON.parse(status.stdout)).toEqual({
        applied: 0,
        journal: migrationTags().length,
        agree: false,
      });

      const backup = await run(["--data-dir", dir, "backup", "status"]);
      expect(backup.code).toBe(0);
      const body = JSON.parse(backup.stdout);
      expect(body.databasePath).toBe(join(dir, "tangerine.db"));
      expect(body.schemaVersion).toBeNull();
      expect(body.sizeBytes).toBeGreaterThanOrEqual(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("disagrees when the bookkeeping table holds a migration the journal does not", async () => {
    const marker = `test-${randomUUID()}`;
    await db.run(sql`insert into __drizzle_migrations (hash, created_at) values (${marker}, ${0})`);
    try {
      const result = await run(["migrate", "status"]);
      const journal = migrationTags().length;
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        applied: journal + 1,
        journal,
        agree: false,
      });
    } finally {
      await db.run(sql`delete from __drizzle_migrations where hash = ${marker}`);
    }
  });
});

describe("backup verify", () => {
  it("refuses before Litestream runs when replication is not configured", async () => {
    const result = await run(["backup", "verify"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/replication is not configured/);
  });
});

describe("backup restore", () => {
  const target = join(tmpdir(), "tangerine-restored.db");

  it("needs --yes, and the plan names the target and the live database", async () => {
    const refused = await run(["backup", "restore", "--output", target]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toMatch(/pass --yes/);

    const planned = await run(["backup", "restore", "--output", target, "--dry-run"]);
    expect(planned.code).toBe(0);
    expect(JSON.parse(planned.stdout)).toEqual({
      dryRun: true,
      operation: "backup.restore",
      plan: { outputPath: resolve(target), livePath: TEST_DATABASE_PATH },
    });
  });

  it("refuses the live database by identity, not by spelling", async () => {
    vi.stubEnv("LITESTREAM_S3_BUCKET", "test-replica");
    const dir = mkdtempSync(join(tmpdir(), "tangerine-restore-refusal-"));
    const link = join(dir, "linked.db");
    const hard = join(dir, "hard-linked.db");
    symlinkSync(TEST_DATABASE_PATH, link);
    linkSync(TEST_DATABASE_PATH, hard);
    try {
      const missingDir = join(dir, "not-there", "out.db");
      const missing = await run(["backup", "restore", "--output", missingDir, "--yes"]);
      expect(missing.code).toBe(2);
      expect(missing.stderr).toMatch(/no directory at .*not-there/);
      for (const output of [
        TEST_DATABASE_PATH,
        link,
        hard,
        `${TEST_DATABASE_PATH}-wal`,
        `${TEST_DATABASE_PATH}-shm`,
      ]) {
        const result = await run(["backup", "restore", "--output", output, "--yes"]);
        expect(result.code, output).toBe(2);
        expect(result.stderr, output).toMatch(/refusing to restore over the live database/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("--credential-file", () => {
  const dir = mkdtempSync(join(tmpdir(), "tangerine-credential-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const credential = { accessKey: "sentinel-access-key", secret: "sentinel-secret" };

  /** Writes the credential and forces the mode, so the process umask cannot decide it. */
  function file(name: string, mode: number): string {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(credential));
    chmodSync(path, mode);
    return path;
  }

  it("reads a credential from a private file, and a group-readable one", () => {
    expect(readCredentialFile(file("private.json", 0o600))).toEqual(credential);
    expect(readCredentialFile(file("group.json", 0o640))).toEqual(credential);
  });

  it("refuses a file the group can write or anyone else can read", () => {
    expect(() => readCredentialFile(file("world.json", 0o644))).toThrow(/mode 0644/);
    expect(() => readCredentialFile(file("group-writable.json", 0o660))).toThrow(/mode 0660/);
  });

  it("is how the registry form of pms connect takes its credential", async () => {
    await seedOrg(db);
    const accepted = await run([
      "pms",
      "connect",
      "--kind",
      "nosuch",
      "--accountRef",
      "acme",
      "--credential-file",
      file("connect.json", 0o600),
    ]);
    expect(accepted.code).toBe(2);
    expect(accepted.stderr).toMatch(/kind must be one of/);

    const refused = await run([
      "pms",
      "connect",
      "--kind",
      "nosuch",
      "--accountRef",
      "acme",
      "--credential-file",
      file("connect-world.json", 0o644),
    ]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toMatch(/mode 0644/);
    expect(refused.stderr).not.toMatch(/kind must be one of/);
  });

  it("is how the registry form of pms rotate takes its credential", async () => {
    await seedOrg(db);
    const result = await run([
      "pms",
      "rotate",
      "--id",
      randomUUID(),
      "--credential-file",
      file("rotate.json", 0o600),
    ]);
    expect(result.code).toBe(3);
    expect(result.stderr).toMatch(/PMS connection not found/);
  });
});
