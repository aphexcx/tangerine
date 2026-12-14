import { and, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import {
  type Call,
  type CallChannel,
  type WebhookEventType,
  type WorkOrder,
  webhookDeliveries,
  webhookEndpoints,
} from "../db/schema.js";
import { runAfterCommit } from "../db/sqlite.js";
import { type EmitOptions, emitEvent } from "../events/emit.js";
import { workOrderToJson } from "../storage/serialize.js";
import { usageFromEvent } from "../telemetry/usage.js";

export type UsageOrigin = {
  origin?: "agent" | "triage" | "api" | undefined;
  channel?: CallChannel | undefined;
};

export type WebhookEnvelope = {
  id: string;
  type: WebhookEventType;
  createdAt: string;
  data: Record<string, unknown>;
};

export function enqueueWebhookEvent(
  db: Db | Tx,
  orgId: string,
  eventType: Exclude<WebhookEventType, "work_order.updated">,
  data: Record<string, unknown>,
  options: EmitOptions & UsageOrigin = {},
): Promise<number> {
  return enqueue(db, orgId, eventType, data, options);
}

async function enqueue(
  db: Db | Tx,
  orgId: string,
  eventType: WebhookEventType,
  data: Record<string, unknown>,
  options: EmitOptions & UsageOrigin,
): Promise<number> {
  const event = await emitEvent(db, orgId, eventType, data, options);
  const origin = options.origin;
  const channel = options.channel;
  runAfterCommit(() =>
    usageFromEvent({
      type: eventType,
      data,
      ...(options.operationId ? { operationId: options.operationId } : {}),
      ...(origin ? { origin } : {}),
      ...(channel ? { channel } : {}),
    }),
  );
  const endpoints = await db
    .select({ id: webhookEndpoints.id })
    .from(webhookEndpoints)
    .where(
      and(
        eq(webhookEndpoints.orgId, orgId),
        eq(webhookEndpoints.active, true),
        sql`exists (select 1 from json_each(${webhookEndpoints.events}) where json_each.value = ${eventType})`,
      ),
    );
  if (endpoints.length === 0) return 0;
  const nextAttemptAt = new Date();
  await db.insert(webhookDeliveries).values(
    endpoints.map((e) => ({
      endpointId: e.id,
      orgId,
      eventType,
      eventId: event.id,
      payload: data,
      nextAttemptAt,
    })),
  );
  return endpoints.length;
}

export function enqueueWorkOrderUpdated(
  db: Db | Tx,
  workOrder: WorkOrder,
  changed: readonly [...(keyof WorkOrder)[], keyof WorkOrder],
  options: EmitOptions & UsageOrigin = {},
): Promise<number> {
  return enqueue(
    db,
    workOrder.orgId,
    "work_order.updated",
    { workOrder: workOrderToJson(workOrder), changed },
    options,
  );
}

function serializeConversation(closed: Call) {
  return {
    id: closed.id,
    twilioCallSid: closed.twilioCallSid,
    provider: closed.provider,
    providerCallId: closed.providerCallId,
    channel: closed.channel,
    propertyId: closed.propertyId,
    residentId: closed.residentId,
    unitId: closed.unitId,
    fromNumber: closed.fromNumber,
    toNumber: closed.toNumber,
    status: closed.status,
    startedAt: closed.startedAt.toISOString(),
    endedAt: closed.endedAt?.toISOString() ?? null,
    durationSeconds: closed.durationSeconds,
    handoffReason: closed.handoffReason,
  };
}

export function enqueueCallCompleted(db: Tx, closed: Call): Promise<number> {
  if (closed.channel !== "voice") {
    return enqueueWebhookEvent(db, closed.orgId, "conversation.completed", {
      conversation: serializeConversation(closed),
    });
  }
  return enqueueWebhookEvent(db, closed.orgId, "call.completed", {
    call: serializeConversation(closed),
  });
}
