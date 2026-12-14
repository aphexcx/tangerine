import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/sqlite-proxy/migrator";
import { loadDatabasePath } from "../config.js";
import { createDb, type Db, type Tx } from "./client.js";
import { isMissingTable } from "./errors.js";

export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/** Drizzle's bookkeeping table, created by the first migration. */
const MIGRATIONS_TABLE = sql`__drizzle_migrations`;

type JournalEntry = { idx: number; tag: string; when: number };

let cachedJournal: JournalEntry[] | undefined;

function journalEntries(): JournalEntry[] {
  if (cachedJournal) return cachedJournal;
  const journal = JSON.parse(
    readFileSync(join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8"),
  ) as { entries?: JournalEntry[] };
  cachedJournal = (journal.entries ?? []).slice().sort((a, b) => a.idx - b.idx);
  return cachedJournal;
}

export function migrationTags(): string[] {
  return journalEntries().map((entry) => entry.tag);
}

/**
 * The tag of the newest applied migration. Drizzle records each applied migration's journal
 * `when` in `created_at`, so the tag comes from the journal itself; nothing is hard-coded. Null
 * when no migration has been applied or the journal cannot name the newest one.
 */
export async function appliedSchemaVersion(db: Db | Tx): Promise<string | null> {
  let rows: unknown[][];
  try {
    rows = await db.values(
      sql`select created_at from ${MIGRATIONS_TABLE} order by created_at desc limit 1`,
    );
  } catch (err) {
    if (isMissingTable(err)) return null;
    throw err;
  }
  const appliedAt = rows[0]?.[0];
  if (appliedAt === undefined || appliedAt === null) return null;
  const when = Number(appliedAt);
  return journalEntries().find((entry) => entry.when === when)?.tag ?? null;
}

export async function appliedMigrationCount(db: Db | Tx): Promise<number> {
  let rows: unknown[][];
  try {
    rows = await db.values(sql`select count(*) from ${MIGRATIONS_TABLE}`);
  } catch (err) {
    if (isMissingTable(err)) return 0;
    throw err;
  }
  return Number(rows[0]?.[0] ?? 0);
}

export async function runMigrations(
  client: { db: Db; sqlite: { exec(sql: string): void } },
  folder: string = MIGRATIONS_FOLDER,
): Promise<void> {
  const { db, sqlite } = client;
  await db.transaction(async () => {
    await migrate(
      db,
      async (queries) => {
        for (const query of queries) sqlite.exec(query);
      },
      { migrationsFolder: folder },
    );
  });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { db, sqlite } = createDb(loadDatabasePath());
  runMigrations({ db, sqlite })
    .then(() => {
      console.log("migrations applied");
      sqlite.close();
    })
    .catch((err) => {
      console.error(err);
      sqlite.close();
      process.exit(1);
    });
}
