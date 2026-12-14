import { and, eq, isNull, lt, ne, or } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { type Call, calls } from "../db/schema.js";
import { enqueueCallCompleted } from "../webhooks/enqueue.js";

export async function closeTextConversation(
  db: Db,
  callId: string,
  options: { idleBefore?: Date } = {},
): Promise<Call | null> {
  return db.transaction(async (tx) => {
    const [call] = await tx.select().from(calls).where(eq(calls.id, callId));
    if (!call || call.channel === "voice" || call.status !== "in_progress") return null;
    if (options.idleBefore && call.lastActivityAt >= options.idleBefore) return null;
    if (
      call.generationLeaseId !== null &&
      call.generationLeaseExpiresAt !== null &&
      call.generationLeaseExpiresAt > new Date()
    )
      return null;
    const endedAt = new Date();
    const [closed] = await tx
      .update(calls)
      .set({
        status: "completed",
        statedLeasingPreferences: null,
        endedAt,
        lastActivityAt: endedAt,
        durationSeconds: Math.max(
          0,
          Math.round((endedAt.getTime() - call.startedAt.getTime()) / 1000),
        ),
        generationLeaseId: null,
        generationLeaseExpiresAt: null,
      })
      .where(eq(calls.id, call.id))
      .returning();
    if (!closed) throw new Error("text close returned no row");
    await enqueueCallCompleted(tx, closed);
    return closed;
  });
}

export async function closeIdleTextConversations(
  db: Db,
  limits: { smsMs: number; webChatMs: number; limit?: number },
): Promise<number> {
  const now = new Date();
  const candidates = await db
    .select({ id: calls.id, channel: calls.channel })
    .from(calls)
    .where(
      and(
        ne(calls.channel, "voice"),
        eq(calls.status, "in_progress"),
        or(
          and(
            eq(calls.channel, "sms"),
            lt(calls.lastActivityAt, new Date(now.getTime() - limits.smsMs)),
          ),
          and(
            eq(calls.channel, "web_chat"),
            lt(calls.lastActivityAt, new Date(now.getTime() - limits.webChatMs)),
          ),
        ),
        or(
          isNull(calls.generationLeaseId),
          isNull(calls.generationLeaseExpiresAt),
          lt(calls.generationLeaseExpiresAt, now),
        ),
      ),
    )
    .limit(limits.limit ?? 100);
  let closed = 0;
  for (const candidate of candidates) {
    const timeout = candidate.channel === "sms" ? limits.smsMs : limits.webChatMs;
    const row = await closeTextConversation(db, candidate.id, {
      idleBefore: new Date(now.getTime() - timeout),
    });
    if (row) closed += 1;
  }
  return closed;
}
