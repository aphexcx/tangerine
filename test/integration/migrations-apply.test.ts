import { randomBytes } from "node:crypto";
import { cp, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createDb } from "../../src/db/client.js";
import { MIGRATIONS_FOLDER, runMigrations } from "../../src/db/migrate.js";
import { testDatabaseDir } from "./test-database.js";

function freshPath(): string {
  return join(testDatabaseDir(), `migrations-${randomBytes(4).toString("hex")}.db`);
}

async function sqlFiles(): Promise<{ name: string; body: string }[]> {
  const names = (await readdir(MIGRATIONS_FOLDER)).filter((name) => name.endsWith(".sql")).sort();
  return Promise.all(
    names.map(async (name) => ({
      name,
      body: await readFile(join(MIGRATIONS_FOLDER, name), "utf8"),
    })),
  );
}

/**
 * The runner hands each `--> statement-breakpoint` chunk to a driver that executes one statement
 * and ignores whatever follows the first semicolon. Stray text in a chunk, a pasted shell line, a
 * half-deleted block, is therefore invisible to a migration that otherwise "succeeds". This is the
 * check that sees it.
 */
describe("migration files", () => {
  it("holds exactly one statement per breakpoint chunk", async () => {
    for (const file of await sqlFiles()) {
      const chunks = file.body
        .split("--> statement-breakpoint")
        .map((chunk) => chunk.trim())
        .filter((chunk) => chunk.length > 0);
      for (const chunk of chunks) {
        const shell = chunk
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => /^(git|pnpm|npm|npx|yarn|echo|cd|sudo|bash|sh|cat|grep)\s/.test(line));
        expect(shell, `${file.name}: ${shell.join(" | ")}`).toEqual([]);
      }
    }
  });
});

describe("applying every migration from an empty file", () => {
  it("keeps existing and new documents private after the visibility migration", async () => {
    const { db, sqlite } = createDb(freshPath());
    try {
      const files = await sqlFiles();
      for (const file of files.filter((file) => !/^0020_/.test(file.name))) sqlite.exec(file.body);
      sqlite.exec("insert into organizations (id, name) values ('org', 'Organization')");
      sqlite.exec(
        "insert into documents (id, org_id, title, content) values ('old', 'org', 'Old', 'content')",
      );
      const target = files.find((file) => /^0020_/.test(file.name));
      if (!target) throw new Error("document visibility migration missing");
      sqlite.exec(target.body);
      sqlite.exec(
        "insert into documents (id, org_id, title, content) values ('new', 'org', 'New', 'content')",
      );
      expect(await db.values(sql`select id, is_public from documents order by id`)).toEqual([
        ["new", 0],
        ["old", 0],
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("backfills and caps attempts on existing calls", async () => {
    const { db, sqlite } = createDb(freshPath());
    try {
      const files = await sqlFiles();
      const target = files.find((file) => /^0015_/.test(file.name));
      if (!target) throw new Error("lookup attempt migration missing");
      sqlite.exec(`create table calls (id text primary key);
        create table call_turns (call_id text, tool_name text);
        insert into calls values ('none'), ('one'), ('many');
        insert into call_turns values ('one', 'lookup_resident'),
          ('many', 'lookup_resident'), ('many', 'lookup_resident'),
          ('many', 'lookup_resident'), ('none', 'create_work_order');`);
      sqlite.exec(target.body);
      expect(await db.values(sql`select id, lookup_attempts from calls order by id`)).toEqual([
        ["many", 2],
        ["none", 0],
        ["one", 1],
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("defaults disclosure on for organizations predating the migration", async () => {
    const { db, sqlite } = createDb(freshPath());
    try {
      const files = await sqlFiles();
      for (const file of files.filter((file) => !/^0005_/.test(file.name))) sqlite.exec(file.body);
      sqlite.exec("insert into organizations (id, name) values ('legacy', 'Legacy')");
      const target = files.find((file) => /^0005_/.test(file.name));
      if (!target) throw new Error("disclosure migration missing");
      sqlite.exec(target.body);
      expect(
        await db.values(
          sql`select recording_disclosure_enabled, recording_disclosure_text from organizations where id = 'legacy'`,
        ),
      ).toEqual([[1, null]]);
    } finally {
      sqlite.close();
    }
  });

  it("creates the operations tables and the new key columns", async () => {
    const path = freshPath();
    const { db, sqlite } = createDb(path);
    try {
      await runMigrations({ db, sqlite });
      const tables = await db.values<[string]>(
        sql`select name from sqlite_master where type = 'table' order by name`,
      );
      const names = tables.map(([name]) => name);
      expect(names).toContain("audit_log");
      expect(names).toContain("idempotency_keys");
      expect(names).toContain("events");
      const deliveries = await db.values<[string]>(
        sql`select name from pragma_table_info('webhook_deliveries')`,
      );
      expect(deliveries.map(([name]) => name)).toContain("event_id");

      const columns = await db.values<[string, string | null]>(
        sql`select name, dflt_value from pragma_table_info('api_keys')`,
      );
      const byName = new Map(columns);
      expect([...byName.keys()]).toEqual(
        expect.arrayContaining(["scopes", "property_ids", "expires_at", "last_used_at"]),
      );
      expect(byName.get("scopes")).toContain("read");
      expect(byName.get("scopes")).toContain("write");
    } finally {
      sqlite.close();
    }
  });

  it("backfills a key that existed before scopes, and only that key", async () => {
    const path = freshPath();
    const { db, sqlite } = createDb(path);
    try {
      const files = await sqlFiles();
      const pre = files.filter((file) => /^000[01]_/.test(file.name));
      const target = files.find((file) => /^0002_/.test(file.name));
      if (!target) throw new Error("the operations migration is missing");
      for (const file of pre) sqlite.exec(file.body);

      const orgId = `org_migrate_${randomBytes(4).toString("hex")}`;
      const legacyId = `key_legacy_${randomBytes(4).toString("hex")}`;
      sqlite.exec(
        `insert into organizations (id, name) values ('${orgId}', 'Before scopes');
         insert into api_keys (id, org_id, name, prefix, key_hash) values ('${legacyId}', '${orgId}', 'legacy', 'tg_live_leg', 'hash_legacy');`,
      );

      sqlite.exec(target.body);

      const [legacy] = await db.values<[string]>(
        sql`select scopes from api_keys where id = ${legacyId}`,
      );
      expect(JSON.parse(legacy?.[0] ?? "[]")).toEqual(["read", "write", "admin"]);

      const freshId = `key_fresh_${randomBytes(4).toString("hex")}`;
      sqlite.exec(
        `insert into api_keys (id, org_id, name, prefix, key_hash) values ('${freshId}', '${orgId}', 'fresh', 'tg_live_new', 'hash_fresh');`,
      );
      const [fresh] = await db.values<[string]>(
        sql`select scopes from api_keys where id = ${freshId}`,
      );
      expect(JSON.parse(fresh?.[0] ?? "[]")).toEqual(["read", "write"]);
    } finally {
      sqlite.close();
    }
  });
});

describe("the lead identity migration", () => {
  async function folderThrough(tag: string) {
    const folder = join(testDatabaseDir(), `migrations-through-${randomBytes(4).toString("hex")}`);
    await cp(MIGRATIONS_FOLDER, folder, { recursive: true });
    const journalPath = join(folder, "meta", "_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
      entries: { idx: number; tag: string }[];
    };
    const last = journal.entries.findIndex((entry) => entry.tag === tag);
    if (last < 0) throw new Error(`missing migration ${tag}`);
    journal.entries = journal.entries.slice(0, last + 1);
    await writeFile(journalPath, JSON.stringify(journal));
    return folder;
  }
  const ledger = (db: ReturnType<typeof createDb>["db"]) =>
    db.values(sql`select hash, created_at from __drizzle_migrations order by id`);
  const leadIndexes = (db: ReturnType<typeof createDb>["db"]) =>
    db.values(
      sql`select name, sql from sqlite_master where type = 'index' and tbl_name = 'leads' order by name`,
    );

  it("applies over data from the previous schema, reruns as a no-op, and leaves the previous migrator nothing to do", async () => {
    const { db, sqlite } = createDb(freshPath());
    try {
      const previous = await folderThrough("0031_call_model_requests");
      await runMigrations({ db, sqlite }, previous);
      sqlite.exec(`insert into organizations (id, name) values ('org', 'Organization');
        insert into properties (id, org_id, name, address) values ('property', 'org', 'Cedar', '1 Main St');
        insert into leads (id, org_id, property_id, name, phone, status, lost_reason) values
          ('ana', 'org', 'property', 'Ana Lee', '+15550007777', 'new', null),
          ('old', 'org', 'property', 'Ana Lee', '+15550007777', 'lost', 'Moved elsewhere'),
          ('cy', 'org', 'property', '  CY   Diaz ', '+15550008888', 'tour_booked', null),
          ('bo', 'org', 'property', 'Bo', '+15550009999', 'leased', null);`);
      const before = await db.values(sql`select * from leads order by id`);
      await runMigrations({ db, sqlite });
      expect(await db.values(sql`select * from leads order by id`)).toEqual(before);
      const indexes = await leadIndexes(db);
      expect(indexes.map(([name]) => name)).toContain("leads_open_phone_name_idx");
      expect(indexes.map(([name]) => name)).not.toContain("leads_open_phone_idx");
      const applied = await ledger(db);
      await runMigrations({ db, sqlite });
      expect(await ledger(db)).toEqual(applied);
      expect(await leadIndexes(db)).toEqual(indexes);
      await runMigrations({ db, sqlite }, previous);
      expect(await ledger(db)).toEqual(applied);
      sqlite.exec(`insert into leads (id, org_id, property_id, name, phone) values
        ('bo2', 'org', 'property', 'Bo Park', '+15550007777')`);
      expect(() =>
        sqlite.exec(`insert into leads (id, org_id, property_id, name, phone) values
          ('cy2', 'org', 'property', 'cy diaz', '+15550008888')`),
      ).toThrow(/UNIQUE/);
    } finally {
      sqlite.close();
    }
  });
});
