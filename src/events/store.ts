import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { StorageDb } from "../db/client.js";
import { type Event, events } from "../db/schema.js";

export const EVENT_PAGE_MAX = 200;
export const EVENT_PAGE_DEFAULT = 50;

export type EventQuery = {
  after?: number | undefined;
  limit: number;
};

export type EventPage = {
  items: Event[];
  nextCursor: string | null;
};

export async function listEvents(
  db: StorageDb,
  orgId: string,
  query: EventQuery,
): Promise<EventPage> {
  const rows = await db
    .select()
    .from(events)
    .where(
      and(
        eq(events.orgId, orgId),
        query.after === undefined ? undefined : gt(events.seq, query.after),
      ),
    )
    .orderBy(asc(events.seq))
    .limit(query.limit);
  return { items: rows, nextCursor: cursorAfter(rows, query.after) };
}

function cursorAfter(rows: Event[], after: number | undefined): string | null {
  const last = rows.at(-1);
  if (last) return String(last.seq);
  return after === undefined ? null : String(after);
}

export async function latestEventSeq(db: StorageDb, orgId: string): Promise<number> {
  const [row] = await db
    .select({ seq: sql<number>`coalesce(max(${events.seq}), 0)` })
    .from(events)
    .where(eq(events.orgId, orgId));
  return Number(row?.seq ?? 0);
}

export function eventToJson(row: Event) {
  return {
    id: row.id,
    seq: row.seq,
    type: row.type,
    createdAt: row.createdAt.toISOString(),
    data: row.data,
  };
}

export type EventJson = ReturnType<typeof eventToJson>;
