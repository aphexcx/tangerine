import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { type Event, type EventType, events } from "../db/schema.js";

export type EmitOptions = {
  operationId?: string | null | undefined;
};

export async function emitEvent(
  db: Db | Tx,
  orgId: string,
  type: EventType,
  data: Record<string, unknown>,
  options: EmitOptions = {},
): Promise<Event> {
  const [row] = await db
    .insert(events)
    .values({
      orgId,
      seq: sql`(select coalesce(max(${events.seq}), 0) + 1 from ${events} where ${events.orgId} = ${orgId})`,
      type,
      data,
      operationId: options.operationId ?? null,
    })
    .returning();
  if (!row) throw new Error("insert returned no row");
  return row;
}
