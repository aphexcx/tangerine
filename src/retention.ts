import { and, eq, inArray, isNotNull, lt, lte } from "drizzle-orm";
import { callModelRequests, calls, callTurns, idempotencyKeys } from "./db/schema.js";
import type { Deps } from "./deps.js";

export const OPERATIONAL_DETAIL_RETENTION_MS = 30 * 86_400_000;

export async function clearOldCallTimings(db: Deps["db"], now = new Date()): Promise<boolean> {
  const cutoff = new Date(now.getTime() - OPERATIONAL_DETAIL_RETENTION_MS);
  const old = await db
    .selectDistinct({ callId: callModelRequests.callId })
    .from(callModelRequests)
    .innerJoin(calls, eq(calls.id, callModelRequests.callId))
    .where(lte(calls.endedAt, cutoff))
    .limit(100);
  const timed = await db
    .selectDistinct({ callId: callTurns.callId })
    .from(callTurns)
    .innerJoin(calls, eq(calls.id, callTurns.callId))
    .where(and(isNotNull(callTurns.durationMs), lte(calls.endedAt, cutoff)))
    .limit(100);
  const ids = [...new Set([...old, ...timed].map((row) => row.callId))];
  if (!ids.length) return false;
  await db.delete(callModelRequests).where(inArray(callModelRequests.callId, ids));
  await db
    .update(callTurns)
    .set({ durationMs: null })
    .where(and(inArray(callTurns.callId, ids), isNotNull(callTurns.durationMs)));
  return true;
}

export async function pruneExpiredIdempotencyKeys(
  db: Deps["db"],
  now = new Date(),
): Promise<boolean> {
  const expired = await db
    .select({ id: idempotencyKeys.id })
    .from(idempotencyKeys)
    .where(lt(idempotencyKeys.expiresAt, now))
    .limit(500);
  if (!expired.length) return false;
  await db.delete(idempotencyKeys).where(
    inArray(
      idempotencyKeys.id,
      expired.map((row) => row.id),
    ),
  );
  return true;
}
