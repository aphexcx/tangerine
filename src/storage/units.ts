import { asc, eq } from "drizzle-orm";
import { type Unit, units } from "../db/schema.js";
import type { StorageDb } from "./types.js";

export async function createUnit(db: StorageDb, propertyId: string, label: string): Promise<Unit> {
  const [row] = await db.insert(units).values({ propertyId, label }).returning();
  if (!row) throw new Error("insert returned no row");
  return row;
}

export async function listUnits(db: StorageDb, propertyId: string): Promise<Unit[]> {
  return db.query.units.findMany({
    where: eq(units.propertyId, propertyId),
    orderBy: asc(units.label),
  });
}

export async function unitBelongsToOrg(
  db: StorageDb,
  orgId: string,
  unitId: string,
): Promise<boolean> {
  const row = await db.query.units.findFirst({
    where: eq(units.id, unitId),
    with: { property: { columns: { orgId: true } } },
  });
  return row?.property?.orgId === orgId;
}
