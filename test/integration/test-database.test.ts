import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../../src/db/client.js";
import { MIGRATIONS_FOLDER } from "../../src/db/migrate.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";
import {
  prepareTemplateDatabase,
  prepareWorkerDatabase,
  pruneAbandonedWorkerDatabases,
  runId,
  runIdFor,
  templateDatabasePath,
  workerDatabasePath,
} from "./test-database.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
afterEach(() => vi.unstubAllEnvs());

const DEAD_PID = 999_999_999;

function isolatedDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tangerine-test-database-"));
  vi.stubEnv("TANGERINE_TEST_DB_DIR", dir);
  return dir;
}

describe("worker databases", () => {
  it("gives this worker its own copy named by run and pool id", () => {
    const poolId = process.env.VITEST_POOL_ID ?? "1";
    expect(TEST_DATABASE_PATH).toBe(workerDatabasePath(poolId, runId()));
    expect(TEST_DATABASE_PATH).toMatch(new RegExp(`worker-${runId()}-${poolId}\\.db$`));
    expect(TEST_DATABASE_PATH).not.toBe(templateDatabasePath());
    expect(process.env.TANGERINE_TEST_DATABASE_WORKER).toBe(`${runId()}:${poolId}`);
  });

  it("copies the template, so a worker's writes never reach it", async () => {
    const before = readFileSync(templateDatabasePath());
    const path = await prepareWorkerDatabase("template-check", "copy");
    try {
      expect(path).not.toBe(templateDatabasePath());
      const copy = createDb(path);
      await seedOrg(copy.db);
      copy.sqlite.close();
      expect(readFileSync(templateDatabasePath()).equals(before)).toBe(true);
    } finally {
      for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
    }
  });

  it("publishes a template only once it is fully migrated", async () => {
    const dir = isolatedDir();
    try {
      const building = prepareTemplateDatabase();
      expect(existsSync(templateDatabasePath())).toBe(false);
      await building;
      expect(readdirSync(dir)).toEqual([templateDatabasePath().slice(dir.length + 1)]);
      const built = createDb(templateDatabasePath());
      const [[applied = 0] = []] = await built.db.values<[number]>(
        sql`select count(*) from __drizzle_migrations`,
      );
      built.sqlite.close();
      const migrations = readdirSync(MIGRATIONS_FOLDER).filter((f) => f.endsWith(".sql"));
      expect(applied).toBe(migrations.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prunes only this host's files whose run is gone", async () => {
    const dir = isolatedDir();
    try {
      const mine = runIdFor(process.pid);
      const files = [
        `worker-${runIdFor(DEAD_PID)}-1.db`,
        `worker-zzzzzz-${DEAD_PID}-1.db`,
        `worker-${runIdFor(process.ppid)}-1.db`,
        `worker-${mine}-1.db`,
      ];
      for (const file of files) writeFileSync(join(dir, file), "");
      await pruneAbandonedWorkerDatabases(mine);
      expect(readdirSync(dir).sort()).toEqual(files.slice(1).sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("truncateAll", () => {
  it("empties tables whose rows reference each other and leaves foreign keys on", async () => {
    await seedOrg(db);
    await truncateAll(db);
    for (const table of ["organizations", "properties", "api_keys"]) {
      const [[count = -1] = []] = await db.values<[number]>(
        sql.raw(`select count(*) from "${table}"`),
      );
      expect([table, count]).toEqual([table, 0]);
    }
    const [[enabled = 0] = []] = await db.values<[number]>(sql`pragma foreign_keys`);
    expect(enabled).toBe(1);
  });
});

describe("truncateAll sweep order", () => {
  it("empties a table whose rows would block deleting their parent first", async () => {
    const { orgId } = await seedOrg(db);
    await db.run(sql`insert into service_generations (org_id, generation) values (${orgId}, 1)`);
    await truncateAll(db);
    const [[orgs = -1] = []] = await db.values<[number]>(sql`select count(*) from organizations`);
    const [[generations = -1] = []] = await db.values<[number]>(
      sql`select count(*) from service_generations`,
    );
    expect([orgs, generations]).toEqual([0, 0]);
  });
});

describe("worker setup", () => {
  it("keeps the worker's database when the setup runs again in the same worker", async () => {
    await truncateAll(db);
    const { orgId } = await seedOrg(db, { name: "Kept By Worker Setup" });
    vi.resetModules();
    await import("./worker-setup.js");
    const reopened = createDb(TEST_DATABASE_PATH);
    try {
      const rows = await reopened.db.values<[string]>(
        sql`select name from organizations where id = ${orgId}`,
      );
      expect(rows).toEqual([["Kept By Worker Setup"]]);
    } finally {
      reopened.sqlite.close();
      await truncateAll(db);
    }
  });
});
