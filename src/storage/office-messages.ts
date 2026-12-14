import { and, eq, inArray } from "drizzle-orm";
import { officeMessages } from "../db/schema.js";
import { type Cursor, cursorCondition, cursorOrder, page } from "../http/pagination.js";
import type { StorageDb } from "./types.js";

export async function listOfficeMessages(
  db: StorageDb,
  orgId: string,
  query: {
    limit: number;
    cursor: Cursor | null;
    propertyId?: string | undefined;
    propertyIds: readonly string[] | null;
  },
) {
  const rows = await db
    .select()
    .from(officeMessages)
    .where(
      and(
        eq(officeMessages.orgId, orgId),
        query.propertyIds === null
          ? undefined
          : inArray(officeMessages.propertyId, [...query.propertyIds]),
        query.propertyId ? eq(officeMessages.propertyId, query.propertyId) : undefined,
        query.cursor ? cursorCondition(officeMessages, query.cursor) : undefined,
      ),
    )
    .orderBy(...cursorOrder(officeMessages))
    .limit(query.limit + 1);
  return page(rows, query.limit);
}

export async function findOfficeMessage(
  db: StorageDb,
  orgId: string,
  id: string,
  propertyIds: readonly string[] | null,
) {
  const rows = await db
    .select()
    .from(officeMessages)
    .where(
      and(
        eq(officeMessages.orgId, orgId),
        eq(officeMessages.id, id),
        propertyIds === null ? undefined : inArray(officeMessages.propertyId, [...propertyIds]),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}
