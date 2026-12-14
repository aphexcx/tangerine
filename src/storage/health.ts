import { sql } from "drizzle-orm";
import { appliedSchemaVersion } from "../db/migrate.js";
import type { StorageDb } from "./types.js";

export async function databaseProbe(
  db: StorageDb,
): Promise<{ ok: boolean; schemaVersion: string | null }> {
  try {
    await db.get(sql`select 1`);
    return { ok: true, schemaVersion: await appliedSchemaVersion(db) };
  } catch {
    return { ok: false, schemaVersion: null };
  }
}
