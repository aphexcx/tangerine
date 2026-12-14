import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  residents,
  units,
  type WorkOrder,
  workOrderEmergencyRank,
  workOrders,
} from "../db/schema.js";
import { badRequest } from "../http/errors.js";
import {
  cursorCondition,
  cursorFromQuery,
  cursorOrder,
  encodeCursor,
  page,
} from "../http/pagination.js";
import { invalidReference } from "../http/schemas.js";
import { enqueueWebhookEvent } from "../webhooks/enqueue.js";
import { workOrderToJson } from "./serialize.js";
import type { Page, StorageDb } from "./types.js";

type WorkOrderRow = typeof workOrders.$inferSelect;

export type WorkOrderListQuery = {
  limit: number;
  cursor?: string | undefined;
  sort?: "newest" | "emergency-first" | undefined;
  propertyId?: string | undefined;
  propertyIds?: readonly string[] | null | undefined;
  status?: WorkOrderRow["status"] | undefined;
  priority?: WorkOrderRow["priority"] | undefined;
};

export type NewWorkOrder = Omit<typeof workOrders.$inferInsert, "orgId">;
export type WorkOrderPatch = {
  [K in keyof Omit<NewWorkOrder, "id">]?: Omit<NewWorkOrder, "id">[K] | undefined;
};

export async function assertUnitInProperty(
  db: StorageDb,
  propertyId: string,
  unitId: string,
): Promise<void> {
  const [row] = await db
    .select({ id: units.id })
    .from(units)
    .where(and(eq(units.id, unitId), eq(units.propertyId, propertyId)));
  if (!row) throw invalidReference("unitId", "unit not found in this property");
}

export async function assertResidentInOrg(
  db: StorageDb,
  orgId: string,
  residentId: string,
): Promise<void> {
  const [row] = await db
    .select({ id: residents.id })
    .from(residents)
    .where(and(eq(residents.id, residentId), eq(residents.orgId, orgId)));
  if (!row) throw invalidReference("residentId", "resident not found in this organization");
}

export async function listWorkOrders(
  db: StorageDb,
  orgId: string,
  query: WorkOrderListQuery,
): Promise<Page<WorkOrder>> {
  const emergencyFirst = query.sort === "emergency-first";
  const rank = workOrderEmergencyRank;
  let cursorRank: number | undefined;
  let cursorValue = query.cursor;
  if (emergencyFirst && cursorValue !== undefined) {
    const match = /^([012])\.(.+)$/.exec(cursorValue);
    if (!match) throw badRequest("invalid cursor");
    cursorRank = Number(match[1]);
    cursorValue = match[2];
  }
  const cursor = cursorFromQuery(cursorValue);
  const filters = [
    eq(workOrders.orgId, orgId),
    query.propertyIds == null ? undefined : inArray(workOrders.propertyId, [...query.propertyIds]),
    query.propertyId ? eq(workOrders.propertyId, query.propertyId) : undefined,
    query.status ? eq(workOrders.status, query.status) : undefined,
    query.priority ? eq(workOrders.priority, query.priority) : undefined,
  ];
  let rows: WorkOrder[];
  if (emergencyFirst && cursor && cursorRank !== undefined) {
    rows = await db
      .select()
      .from(workOrders)
      .where(and(...filters, sql`${rank} = ${cursorRank}`, cursorCondition(workOrders, cursor)))
      .orderBy(...cursorOrder(workOrders))
      .limit(query.limit + 1);
    if (rows.length <= query.limit) {
      const later = await db
        .select()
        .from(workOrders)
        .where(and(...filters, sql`${rank} > ${cursorRank}`))
        .orderBy(asc(rank), ...cursorOrder(workOrders))
        .limit(query.limit + 1 - rows.length);
      rows.push(...later);
    }
  } else {
    rows = await db
      .select()
      .from(workOrders)
      .where(and(...filters, cursor ? cursorCondition(workOrders, cursor) : undefined))
      .orderBy(
        ...(emergencyFirst ? [asc(rank), ...cursorOrder(workOrders)] : cursorOrder(workOrders)),
      )
      .limit(query.limit + 1);
  }
  const result = page(rows, query.limit);
  const last = result.items.at(-1);
  if (emergencyFirst && result.nextCursor && last) {
    const lastRank =
      last.priority === "emergency"
        ? 0
        : ["open", "assigned", "in_progress"].includes(last.status)
          ? 1
          : 2;
    result.nextCursor = `${lastRank}.${encodeCursor(last)}`;
  }
  return result;
}

export async function findWorkOrder(
  db: StorageDb,
  orgId: string,
  id: string,
): Promise<WorkOrder | null> {
  const [row] = await db
    .select()
    .from(workOrders)
    .where(and(eq(workOrders.id, id), eq(workOrders.orgId, orgId)));
  return row ?? null;
}

export async function createWorkOrder(
  db: StorageDb,
  orgId: string,
  body: NewWorkOrder,
): Promise<WorkOrder> {
  const [created] = await db
    .insert(workOrders)
    .values({ orgId, ...body })
    .returning();
  if (!created) throw new Error("insert returned no row");
  await enqueueWebhookEvent(
    db,
    orgId,
    "work_order.created",
    { workOrder: workOrderToJson(created) },
    { origin: "api" },
  );
  return created;
}

export async function updateWorkOrder(
  db: StorageDb,
  orgId: string,
  id: string,
  patch: WorkOrderPatch,
  expectedStatus?: WorkOrderRow["status"],
): Promise<WorkOrder | null> {
  if (patch.status !== undefined && expectedStatus === undefined) {
    throw new Error("work order status update requires an expected status");
  }
  const [row] = await db
    .update(workOrders)
    .set(patch)
    .where(
      and(
        eq(workOrders.id, id),
        eq(workOrders.orgId, orgId),
        expectedStatus === undefined ? undefined : eq(workOrders.status, expectedStatus),
      ),
    )
    .returning();
  return row ?? null;
}
