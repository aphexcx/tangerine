import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli.js";
import { createDb } from "../../src/db/client.js";
import { MIGRATIONS_FOLDER, runMigrations } from "../../src/db/migrate.js";
import { TEST_DATABASE_PATH, testDb } from "./db.js";
import { testDatabaseDir } from "./test-database.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
afterEach(() => vi.restoreAllMocks());

const CONCURRENT_MIGRATORS = 3;

async function journalLength(): Promise<number> {
  const journal = JSON.parse(
    await readFile(join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8"),
  );
  return journal.entries.length;
}

describe("runMigrations", () => {
  it("serializes replicas that migrate a fresh database at the same time", async () => {
    const path = join(testDatabaseDir(), `migrate-${randomBytes(4).toString("hex")}.db`);
    const replicas = Array.from({ length: CONCURRENT_MIGRATORS }, () => createDb(path));
    try {
      await Promise.all(replicas.map((replica) => runMigrations(replica)));
      const [first] = replicas;
      if (!first) throw new Error("no replica");
      const rows = await first.db.values<[number]>(sql`select count(*) from __drizzle_migrations`);
      expect(rows[0]?.[0]).toBe(await journalLength());
    } finally {
      for (const replica of replicas) replica.sqlite.close();
    }
  });

  it("takes the write lock before the migrator reads the applied set", async () => {
    const path = join(testDatabaseDir(), `migrate-lock-${randomBytes(4).toString("hex")}.db`);
    const probe = createDb(path);
    const prepared = vi.spyOn(probe.sqlite, "prepare");
    try {
      await runMigrations(probe);
      const statements = prepared.mock.calls.map(([query]) => query);
      const begins = statements.filter((query) => /^\s*begin/i.test(query));
      const firstRead = statements.findIndex((query) =>
        /^\s*select\b.*__drizzle_migrations/is.test(query),
      );
      expect(begins).toEqual(["begin immediate"]);
      expect(firstRead).toBeGreaterThan(statements.indexOf("begin immediate"));
    } finally {
      prepared.mockRestore();
      probe.sqlite.close();
    }
  });
});

describe("migration chunks", () => {
  it("runs every statement in one chunk instead of dropping the rest", async () => {
    // Drizzle splits on `--> statement-breakpoint`; a chunk with two statements used to reach
    // `prepare`, which compiles only the first and silently discards the rest.
    const folder = mkdtempSync(join(tmpdir(), "tangerine-migrations-"));
    mkdirSync(join(folder, "meta"), { recursive: true });
    writeFileSync(
      join(folder, "meta", "_journal.json"),
      JSON.stringify({
        version: "6",
        dialect: "sqlite",
        entries: [
          { idx: 0, version: "6", when: 1_700_000_000_000, tag: "0000_two", breakpoints: true },
        ],
      }),
    );
    writeFileSync(
      join(folder, "0000_two.sql"),
      "create table first_table (id integer);\ncreate table second_table (id integer);\n",
    );
    const path = join(testDatabaseDir(), `migrate-chunk-${randomBytes(4).toString("hex")}.db`);
    const probe = createDb(path);
    try {
      await runMigrations(probe, folder);
      const tables = await probe.db.values<[string]>(
        sql`select name from sqlite_master where type = 'table' order by name`,
      );
      expect(tables.map(([name]) => name)).toEqual([
        "__drizzle_migrations",
        "first_table",
        "second_table",
      ]);
    } finally {
      probe.sqlite.close();
    }
  });
});

describe("full-text index", () => {
  it("exists after migration and reports itself consistent with the chunk table", async () => {
    const objects = await db.values<[string, string]>(sql`
      select name, type from sqlite_master where name like 'document_chunks_fts%'
    `);
    const triggers = objects.filter(([, type]) => type === "trigger").map(([name]) => name);
    expect(triggers.sort()).toEqual([
      "document_chunks_fts_delete",
      "document_chunks_fts_insert",
      "document_chunks_fts_update",
    ]);
    // On an empty table `integrity-check` proves nothing: it only compares index entries against
    // the content table. Write through the triggers first, and delete one row so the delete
    // trigger runs too; a rebuild that dropped the triggers then fails here instead of passing.
    const suffix = randomBytes(4).toString("hex");
    const orgId = `org_fts_${suffix}`;
    const documentId = `doc_fts_${suffix}`;
    const kept = `chunk_${suffix}_a`;
    const removed = `chunk_${suffix}_b`;
    try {
      await db.run(sql`insert into organizations (id, name) values (${orgId}, ${"FTS Test"})`);
      await db.run(sql`
        insert into documents (id, org_id, title, kind, content)
        values (${documentId}, ${orgId}, ${"Lease"}, ${"lease"}, ${"body"})
      `);
      await db.run(sql`
        insert into document_chunks (id, document_id, org_id, ord, content) values
          (${kept}, ${documentId}, ${orgId}, 0, ${"The water heater leaking."}),
          (${removed}, ${documentId}, ${orgId}, 1, ${"Bins are in the alley."})
      `);
      await db.run(sql`delete from document_chunks where id = ${removed}`);

      // `integrity-check` compares the index against the content table and throws if a rowid
      // drifted, which is what a table rebuild without the triggers would leave behind.
      await expect(
        db.run(
          sql`insert into document_chunks_fts (document_chunks_fts, rank) values ('integrity-check', 1)`,
        ),
      ).resolves.toBeDefined();
      const hits = await db.values<[string]>(sql`
        select c.id from document_chunks_fts f join document_chunks c on c.chunk_no = f.rowid
        where f.document_chunks_fts match ${'"heat"*'}
      `);
      expect(hits.map(([id]) => id)).toContain(kept);
      expect(hits.map(([id]) => id)).not.toContain(removed);
    } finally {
      await db.run(sql`delete from organizations where id = ${orgId}`);
    }
  });
});

describe("cli migrate", () => {
  it("runs with only the database path in the environment", async () => {
    const saved = process.env;
    process.env = { PATH: saved.PATH, TANGERINE_DB_PATH: TEST_DATABASE_PATH };
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await main(["migrate"])).toBe(0);
    } finally {
      process.env = saved;
    }
    expect(stderr).not.toHaveBeenCalled();
    expect(stdout).toHaveBeenCalledWith('{"migrated":true}\n');
  });
});
