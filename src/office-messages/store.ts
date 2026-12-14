import { and, eq } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { calls, officeMessages } from "../db/schema.js";
import { enqueueWebhookEvent } from "../webhooks/enqueue.js";

export type OfficeMessageInput = typeof officeMessages.$inferInsert;

export async function saveOfficeMessage(tx: Tx, input: OfficeMessageInput) {
  const sourceId = input.callId ?? input.conversationId;
  if (!sourceId || (input.callId && input.conversationId)) {
    throw new Error("An office message requires exactly one source");
  }
  const [source] = await tx
    .select({ channel: calls.channel })
    .from(calls)
    .where(
      and(
        eq(calls.id, sourceId),
        eq(calls.orgId, input.orgId),
        eq(calls.propertyId, input.propertyId),
      ),
    );
  if (!source || (input.callId ? source.channel !== "voice" : source.channel === "voice")) {
    throw new Error("Office message source is unavailable");
  }
  const [message] = await tx
    .insert(officeMessages)
    .values(input)
    .onConflictDoNothing({ target: [officeMessages.orgId, officeMessages.idempotencyKey] })
    .returning();
  if (!message) {
    const [existing] = await tx
      .select()
      .from(officeMessages)
      .where(
        and(
          eq(officeMessages.orgId, input.orgId),
          eq(officeMessages.idempotencyKey, input.idempotencyKey),
        ),
      );
    if (
      !existing ||
      existing.propertyId !== input.propertyId ||
      existing.callId !== (input.callId ?? null) ||
      existing.conversationId !== (input.conversationId ?? null) ||
      existing.lineId !== input.lineId ||
      existing.lineRevision !== input.lineRevision ||
      existing.workflowId !== input.workflowId ||
      existing.kind !== input.kind ||
      existing.callerStatedName !== (input.callerStatedName ?? null) ||
      existing.callerStatedCallback !== (input.callerStatedCallback ?? null) ||
      existing.body !== input.body ||
      JSON.stringify(existing.details) !== JSON.stringify(input.details) ||
      existing.identityStatus !== input.identityStatus ||
      existing.residentId !== (input.residentId ?? null) ||
      existing.unitId !== (input.unitId ?? null)
    ) {
      throw new Error("Office message idempotency key conflict");
    }
    return { message: existing, created: false };
  }
  await enqueueWebhookEvent(tx, message.orgId, "office_message.created", {
    messageId: message.id,
    propertyId: message.propertyId,
    callId: message.callId,
    conversationId: message.conversationId,
    kind: message.kind,
    identityStatus: message.identityStatus,
    createdAt: message.createdAt.toISOString(),
  });
  return { message, created: true };
}
