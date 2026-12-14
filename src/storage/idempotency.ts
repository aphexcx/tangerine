import { and, eq, inArray, or, sql } from "drizzle-orm";
import { idempotencyKeys } from "../db/schema.js";
import type { StorageDb } from "./types.js";

export const RESIDENT_RESPONSES = {
  "resident.create": "$.id",
  "resident.update": "$.id",
} as const;

export const LEAD_RESPONSES = {
  "lead.create": "$.id",
  "lead.update": "$.id",
  "lead.add-note": "$.leadId",
  "tour.create": "$.leadId",
  "tour.update": "$.leadId",
  "tour.cancel": "$.leadId",
} as const;

export const PROPERTY_CASCADE_REPLIES: Readonly<Record<string, Readonly<Record<string, string>>>> =
  {
    call_emergency_intents: {},
    call_initializations: {},
    call_leases: {},
    call_model_requests: {},
    call_session_anchors: {},
    call_turns: {},
    call_workflow_lookup_failures: {},
    call_workflow_switches: {},
    call_workflows: {},
    calls: { "call.review": "$.propertyId" },
    channel_messages: {},
    document_chunks: {},
    documents: {
      "document.create": "$.id",
      "document.update": "$.id",
      "document.visibility": "$.id",
    },
    lead_capture_receipts: {},
    lead_events: { "lead.add-note": "$.leadId" },
    leads: { "lead.create": "$.id", "lead.update": "$.id" },
    listings: {
      "listing.create": "$.propertyId",
      "listing.update": "$.propertyId",
      "listing.replace-all": "$.items[0].propertyId",
    },
    notification_confirmation_requests: {},
    notification_contacts: {
      "notification-contact.create": "$.id",
      "notification-contact.update": "$.id",
    },
    notification_deliveries: { "notification-contact.test": "$.deliveryId" },
    notification_digest_activation: {},
    notification_digest_runs: {},
    notification_settings: { "notification-settings.put": "$.propertyId" },
    office_message_intents: {},
    office_messages: {},
    property_facts: { "property-facts.put": "$.propertyId" },
    sms_numbers: {},
    sms_opt_outs: {},
    tour_feeds: {},
    tour_settings: { "tour.settings-put": "$.propertyId" },
    tours: {
      "tour.create": "$.propertyId",
      "tour.update": "$.propertyId",
      "tour.cancel": "$.propertyId",
    },
    triages: {},
    units: { "unit.create": "$.id", "unit.update": "$.id" },
    widget_keys: {},
    widget_sessions: {},
    work_order_notes: { "work-order-note.create": "$.workOrderId" },
    work_orders: { "work-order.create": "$.id", "work-order.update": "$.id" },
  };

export const PROPERTY_CHILD_REPLIES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.values(PROPERTY_CASCADE_REPLIES).flatMap((replies) => Object.entries(replies)),
);

export const DELETED_RECORD_REPLIES: Readonly<
  Record<string, { input: string; replies: Readonly<Record<string, string>> }>
> = {
  "document.delete": {
    input: "id",
    replies: { "document.create": "$.id", "document.update": "$.id" },
  },
  "lead.delete": { input: "id", replies: LEAD_RESPONSES },
  "listing.delete": {
    input: "listingId",
    replies: { "listing.create": "$.id", "listing.update": "$.id" },
  },
  "notification-contact.delete": {
    input: "id",
    replies: { "notification-contact.create": "$.id", "notification-contact.update": "$.id" },
  },
  "pms.disconnect": { input: "id", replies: {} },
  "property.delete": {
    input: "id",
    replies: {
      "property.create": "$.id",
      "property.update": "$.id",
      "property.set-phone": "$.propertyId",
    },
  },
  "resident.delete": { input: "id", replies: RESIDENT_RESPONSES },
  "tour.feed-revoke": { input: "propertyId", replies: {} },
  "webhook.delete": {
    input: "id",
    replies: { "webhook.create": "$.id", "webhook.update": "$.id" },
  },
};

export async function redactStoredResponses(
  db: StorageDb,
  orgId: string,
  ids: readonly string[],
  paths: Readonly<Record<string, string>>,
): Promise<void> {
  if (ids.length === 0 || Object.keys(paths).length === 0) return;
  const operationsByPath = new Map<string, string[]>();
  for (const [operationId, path] of Object.entries(paths))
    operationsByPath.set(path, [...(operationsByPath.get(path) ?? []), operationId]);
  const named = JSON.stringify(ids);
  await db
    .update(idempotencyKeys)
    .set({ response: "null", requestHash: "redacted" })
    .where(
      and(
        eq(idempotencyKeys.orgId, orgId),
        or(
          ...[...operationsByPath].map(([path, operationIds]) =>
            and(
              inArray(idempotencyKeys.operationId, operationIds),
              sql`json_extract(${idempotencyKeys.response}, ${path}) in (select value from json_each(${named}))`,
            ),
          ),
        ),
      ),
    );
}
