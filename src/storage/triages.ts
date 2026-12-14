import { type Triage, triages } from "../db/schema.js";
import type { StorageDb } from "./types.js";

export type NewTriage = Omit<typeof triages.$inferInsert, "orgId">;

export const roundConfidenceToHundredths = (confidence: number): number =>
  Math.round(confidence * 100) / 100;

export async function insertTriage(db: StorageDb, orgId: string, body: NewTriage): Promise<Triage> {
  const [row] = await db
    .insert(triages)
    .values({ orgId, ...body })
    .returning();
  if (!row) throw new Error("insert returned no row");
  return row;
}
