import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { calls, workOrderNotes } from "../db/schema.js";
import { cursorCondition, cursorFromQuery, cursorOrder, page } from "../http/pagination.js";
import type { ListQuery, StorageDb } from "./types.js";

export async function listWorkOrderNotes(
  db: StorageDb,
  orgId: string,
  workOrderId: string,
  query: ListQuery,
  propertyIds?: readonly string[] | null,
) {
  const cursor = cursorFromQuery(query.cursor);
  const rows = await db
    .select()
    .from(workOrderNotes)
    .where(
      and(
        eq(workOrderNotes.orgId, orgId),
        eq(workOrderNotes.workOrderId, workOrderId),
        propertyIds == null
          ? undefined
          : or(
              and(isNull(workOrderNotes.callId), eq(workOrderNotes.operatorCreated, true)),
              inArray(
                workOrderNotes.callId,
                db
                  .select({ id: calls.id })
                  .from(calls)
                  .where(and(eq(calls.orgId, orgId), inArray(calls.propertyId, [...propertyIds]))),
              ),
            ),
        cursor ? cursorCondition(workOrderNotes, cursor) : undefined,
      ),
    )
    .orderBy(...cursorOrder(workOrderNotes))
    .limit(query.limit + 1);
  return page(rows, query.limit);
}

export async function createWorkOrderNote(
  db: StorageDb,
  orgId: string,
  workOrderId: string,
  body: string,
) {
  const [row] = await db
    .insert(workOrderNotes)
    .values({ orgId, workOrderId, body, operatorCreated: true })
    .returning();
  if (!row) throw new Error("work order note insert returned no row");
  return row;
}
