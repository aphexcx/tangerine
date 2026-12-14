import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  type Call,
  type CallTurn,
  callModelRequests,
  calls,
  callTurns,
  callWorkflowSwitches,
  type Triage,
  triages,
  type Urgency,
  type WorkOrder,
  workOrders,
} from "../db/schema.js";
import type { Cursor } from "../http/pagination.js";
import { cursorCondition, cursorOrder, page } from "../http/pagination.js";
import type { Page, StorageDb } from "./types.js";

type CallRow = typeof calls.$inferSelect;

export type CallListQuery = {
  limit: number;
  cursor?: Cursor | null;
  propertyId?: string | undefined;
  propertyIds?: readonly string[] | null | undefined;
  channel?: CallRow["channel"] | "all" | undefined;
  status?: CallRow["status"] | undefined;
  triageStatus?: CallRow["triageStatus"] | undefined;
  reviewState?: CallRow["reviewState"] | undefined;
};

export type CallDetail = {
  call: Call;
  turns: CallTurn[];
  triages: Triage[];
  workOrders: WorkOrder[];
  workflowSwitches: (typeof callWorkflowSwitches.$inferSelect)[];
  modelRequests: (typeof callModelRequests.$inferSelect)[];
};

export async function listCalls(
  db: StorageDb,
  orgId: string,
  query: CallListQuery,
): Promise<Page<Call & { severity: Urgency | null }>> {
  const rows = await db
    .select({
      call: calls,
      severity: sql<Urgency | null>`(
      select triages.urgency from triages
      where triages.call_id = calls.id and triages.org_id = calls.org_id
        ${query.propertyIds == null ? sql`` : sql`and ${inArray(triages.propertyId, [...query.propertyIds])}`}
      order by case triages.urgency
        when 'emergency' then 0 when 'urgent' then 1 when 'routine' then 2 else 3 end,
        triages.created_at desc, triages.id desc
      limit 1
    )`,
    })
    .from(calls)
    .where(
      and(
        eq(calls.orgId, orgId),
        query.propertyIds == null ? undefined : inArray(calls.propertyId, [...query.propertyIds]),
        query.propertyId ? eq(calls.propertyId, query.propertyId) : undefined,
        query.channel === undefined || query.channel === "all"
          ? undefined
          : eq(calls.channel, query.channel),
        query.status ? eq(calls.status, query.status) : undefined,
        query.triageStatus ? eq(calls.triageStatus, query.triageStatus) : undefined,
        query.reviewState ? eq(calls.reviewState, query.reviewState) : undefined,
        query.cursor ? cursorCondition(calls, query.cursor) : undefined,
      ),
    )
    .orderBy(...cursorOrder(calls))
    .limit(query.limit + 1);
  return page(
    rows.map(({ call, severity }) => ({ ...call, severity })),
    query.limit,
  );
}

export async function updateCallReview(
  db: StorageDb,
  orgId: string,
  id: string,
  from: CallRow["reviewState"],
  reviewState: CallRow["reviewState"],
): Promise<Call | null> {
  const [row] = await db
    .update(calls)
    .set({ reviewState, updatedAt: new Date() })
    .where(and(eq(calls.id, id), eq(calls.orgId, orgId), eq(calls.reviewState, from)))
    .returning();
  return row ?? null;
}

export async function findCall(db: StorageDb, orgId: string, id: string): Promise<Call | null> {
  const [row] = await db
    .select()
    .from(calls)
    .where(and(eq(calls.id, id), eq(calls.orgId, orgId)));
  return row ?? null;
}

export async function getCallDetail(
  db: StorageDb,
  orgId: string,
  id: string,
  propertyIds?: readonly string[] | null,
): Promise<CallDetail | null> {
  const call = await findCall(db, orgId, id);
  if (!call) return null;
  const [turns, triageRows, workOrderRows, switches, modelRequests] = await Promise.all([
    db.select().from(callTurns).where(eq(callTurns.callId, id)).orderBy(asc(callTurns.seq)),
    db
      .select()
      .from(triages)
      .where(
        and(
          eq(triages.callId, id),
          propertyIds == null ? undefined : inArray(triages.propertyId, [...propertyIds]),
        ),
      )
      .orderBy(desc(triages.createdAt)),
    db
      .select()
      .from(workOrders)
      .where(
        and(
          eq(workOrders.callId, id),
          propertyIds == null ? undefined : inArray(workOrders.propertyId, [...propertyIds]),
        ),
      )
      .orderBy(desc(workOrders.createdAt)),
    db
      .select()
      .from(callWorkflowSwitches)
      .where(eq(callWorkflowSwitches.callId, id))
      .orderBy(asc(callWorkflowSwitches.seq)),
    db
      .select()
      .from(callModelRequests)
      .where(eq(callModelRequests.callId, id))
      .orderBy(asc(callModelRequests.startedAt), asc(callModelRequests.id)),
  ]);
  return {
    call,
    turns,
    triages: triageRows,
    workOrders: workOrderRows,
    workflowSwitches: switches,
    modelRequests,
  };
}
