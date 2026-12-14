import { and, count, eq, inArray } from "drizzle-orm";
import { isUniqueViolation } from "../db/errors.js";
import {
  calls,
  documents,
  leads,
  notificationContacts,
  notificationDeliveries,
  type Property,
  properties,
  units,
  workOrders,
} from "../db/schema.js";
import { conflict } from "../http/errors.js";
import type { Cursor } from "../http/pagination.js";
import { cursorCondition, cursorOrder, page } from "../http/pagination.js";
import { PROPERTY_CHILD_REPLIES, redactStoredResponses } from "./idempotency.js";
import type { Page, StorageDb } from "./types.js";

export type CreatePropertyInput = {
  name: string;
  address: string;
  timezone?: string | undefined;
  emergencyContactPhone?: string | null | undefined;
  notes?: string | null | undefined;
};

export type UpdatePropertyInput = {
  [K in keyof CreatePropertyInput]?: CreatePropertyInput[K] | undefined;
};

export async function findOrgProperty(
  db: StorageDb,
  orgId: string,
  propertyId: string,
): Promise<Property | null> {
  const row = await db.query.properties.findFirst({
    where: and(eq(properties.id, propertyId), eq(properties.orgId, orgId)),
  });
  return row ?? null;
}

export async function orgPropertyIds(
  db: StorageDb,
  orgId: string,
  ids: readonly string[],
): Promise<string[]> {
  const rows = await db
    .select({ id: properties.id })
    .from(properties)
    .where(and(eq(properties.orgId, orgId), inArray(properties.id, [...ids])));
  return rows.map((row) => row.id);
}

export async function createProperty(
  db: StorageDb,
  orgId: string,
  input: CreatePropertyInput,
): Promise<Property> {
  const [row] = await db
    .insert(properties)
    .values({ orgId, ...input })
    .returning();
  if (!row) throw new Error("insert returned no row");
  return row;
}

export async function listProperties(
  db: StorageDb,
  orgId: string,
  query: { limit: number; cursor: Cursor | null; propertyIds?: readonly string[] | null },
): Promise<Page<Property>> {
  const rows = await db
    .select()
    .from(properties)
    .where(
      and(
        eq(properties.orgId, orgId),
        query.propertyIds ? inArray(properties.id, [...query.propertyIds]) : undefined,
        query.cursor ? cursorCondition(properties, query.cursor) : undefined,
      ),
    )
    .orderBy(...cursorOrder(properties))
    .limit(query.limit + 1);
  return page(rows, query.limit);
}

export async function updateProperty(
  db: StorageDb,
  orgId: string,
  id: string,
  input: UpdatePropertyInput,
): Promise<Property | null> {
  const [row] = await db
    .update(properties)
    .set(input)
    .where(and(eq(properties.id, id), eq(properties.orgId, orgId)))
    .returning();
  return row ?? null;
}

export async function deleteProperty(db: StorageDb, orgId: string, id: string): Promise<boolean> {
  const children = (
    await db.select({ id: units.id }).from(units).where(eq(units.propertyId, id))
  ).map((row) => row.id);
  for (const table of [
    leads,
    documents,
    workOrders,
    notificationContacts,
    notificationDeliveries,
  ]) {
    const rows = await db
      .select({ id: table.id })
      .from(table)
      .where(and(eq(table.propertyId, id), eq(table.orgId, orgId)));
    children.push(...rows.map((row) => row.id));
  }
  const deleted = await db
    .delete(properties)
    .where(and(eq(properties.id, id), eq(properties.orgId, orgId)))
    .returning({ id: properties.id });
  if (deleted.length === 0) return false;
  await redactStoredResponses(db, orgId, [id, ...children], PROPERTY_CHILD_REPLIES);
  return true;
}

export async function setPropertyPhone(
  db: StorageDb,
  orgId: string,
  id: string,
  phone: string | null,
): Promise<Property | null> {
  try {
    const [row] = await db
      .update(properties)
      .set({ phoneNumber: phone })
      .where(and(eq(properties.id, id), eq(properties.orgId, orgId)))
      .returning();
    return row ?? null;
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict(`${phone} already rings another property`);
    throw err;
  }
}

export async function propertyCascadeCounts(
  db: StorageDb,
  propertyId: string,
): Promise<Record<string, number>> {
  const [unitRow] = await db
    .select({ n: count() })
    .from(units)
    .where(eq(units.propertyId, propertyId));
  const [documentRow] = await db
    .select({ n: count() })
    .from(documents)
    .where(eq(documents.propertyId, propertyId));
  const [callRow] = await db
    .select({ n: count() })
    .from(calls)
    .where(eq(calls.propertyId, propertyId));
  const [workOrderRow] = await db
    .select({ n: count() })
    .from(workOrders)
    .where(eq(workOrders.propertyId, propertyId));
  return {
    units: Number(unitRow?.n ?? 0),
    documents: Number(documentRow?.n ?? 0),
    calls: Number(callRow?.n ?? 0),
    workOrders: Number(workOrderRow?.n ?? 0),
  };
}
