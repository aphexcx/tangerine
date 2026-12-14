import { and, eq, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import { type Resident, residentImportRows, residents, units } from "../db/schema.js";
import type { Cursor } from "../http/pagination.js";
import { cursorCondition, cursorOrder, page } from "../http/pagination.js";
import {
  type State,
  type TransitionRecord,
  transition,
} from "../operations/resident-import-lifecycle.js";
import type { Page, StorageDb } from "./types.js";

export type CreateResidentInput = {
  name: string;
  unitId?: string | null | undefined;
  phone?: string | null | undefined;
  email?: string | null | undefined;
};

export type UpdateResidentInput = {
  [K in keyof CreateResidentInput]?: CreateResidentInput[K] | undefined;
};

export async function createResident(
  db: StorageDb,
  orgId: string,
  input: CreateResidentInput,
): Promise<Resident> {
  const [row] = await db
    .insert(residents)
    .values({ orgId, ...input })
    .returning();
  if (!row) throw new Error("insert returned no row");
  return row;
}

export async function listResidents(
  db: StorageDb,
  orgId: string,
  query: {
    limit: number;
    cursor: Cursor | null;
    unitId?: string | undefined;
    propertyId?: string | undefined;
    propertyIds?: readonly string[] | null | undefined;
  },
): Promise<Page<Resident>> {
  const rows = await db
    .select()
    .from(residents)
    .where(
      and(
        eq(residents.orgId, orgId),
        query.propertyIds
          ? inArray(
              residents.unitId,
              db
                .select({ id: units.id })
                .from(units)
                .where(inArray(units.propertyId, [...query.propertyIds])),
            )
          : undefined,
        query.unitId ? eq(residents.unitId, query.unitId) : undefined,
        query.propertyId
          ? inArray(
              residents.unitId,
              db.select({ id: units.id }).from(units).where(eq(units.propertyId, query.propertyId)),
            )
          : undefined,
        query.cursor ? cursorCondition(residents, query.cursor) : undefined,
      ),
    )
    .orderBy(...cursorOrder(residents))
    .limit(query.limit + 1);
  return page(rows, query.limit);
}

export async function getResident(
  db: StorageDb,
  orgId: string,
  id: string,
): Promise<Resident | null> {
  const row = await db.query.residents.findFirst({
    where: and(eq(residents.id, id), eq(residents.orgId, orgId)),
  });
  return row ?? null;
}

export async function updateResident(
  db: StorageDb,
  orgId: string,
  id: string,
  input: UpdateResidentInput,
): Promise<Resident | null> {
  const [row] = await db
    .update(residents)
    .set(input)
    .where(and(eq(residents.id, id), eq(residents.orgId, orgId)))
    .returning();
  return row ?? null;
}

export async function deleteResident(
  db: StorageDb,
  orgId: string,
  id: string,
  transitions: TransitionRecord[] = [],
): Promise<boolean> {
  const deleted = await db
    .delete(residents)
    .where(and(eq(residents.id, id), eq(residents.orgId, orgId)))
    .returning({ id: residents.id });
  if (deleted.length > 0) {
    for (const from of [
      "redacted",
      "failed",
      "matched",
      "created",
      "other",
    ] as const satisfies readonly State[]) {
      const decision = transition(from, "redact");
      if (!decision.ok) throw new Error(decision.reason.message);
      const updated = await db
        .update(residentImportRows)
        .set({
          rowKey: sql`'redacted:' || lower(hex(randomblob(16)))`,
          requestHash: "redacted",
          residentId: null,
          error: null,
        })
        .where(
          and(
            eq(residentImportRows.orgId, orgId),
            or(
              eq(residentImportRows.residentId, id),
              and(
                eq(residentImportRows.status, "failed"),
                ne(residentImportRows.requestHash, "redacted"),
              ),
            ),
            from === "redacted"
              ? eq(residentImportRows.requestHash, "redacted")
              : and(
                  ne(residentImportRows.requestHash, "redacted"),
                  from === "other"
                    ? notInArray(residentImportRows.status, ["failed", "matched", "created"])
                    : eq(residentImportRows.status, from),
                ),
          ),
        )
        .returning({ importId: residentImportRows.importId });
      for (const row of updated)
        transitions.push({ id: row.importId, from, event: "redact", to: decision.to });
    }
  }
  return deleted.length > 0;
}
