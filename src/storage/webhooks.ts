import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  type WebhookDelivery,
  type WebhookEndpoint,
  type WebhookEventType,
  webhookDeliveries,
  webhookEndpoints,
} from "../db/schema.js";
import type { Cursor } from "../http/pagination.js";
import { cursorCondition, cursorOrder, page } from "../http/pagination.js";
import type { Page, StorageDb } from "./types.js";

export type WebhookEndpointListQuery = { limit: number; cursor?: Cursor | null };

type WebhookDeliveryRow = typeof webhookDeliveries.$inferSelect;

export type WebhookDeliveryListQuery = {
  limit: number;
  cursor?: Cursor | null;
  endpointId?: string | undefined;
  status?: WebhookDeliveryRow["status"] | undefined;
};

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

export async function createWebhookEndpoint(
  db: StorageDb,
  orgId: string,
  input: { url: string; events: WebhookEventType[] },
): Promise<WebhookEndpoint> {
  const [row] = await db
    .insert(webhookEndpoints)
    .values({
      orgId,
      url: input.url,
      events: [...new Set(input.events)],
      secret: generateWebhookSecret(),
    })
    .returning();
  if (!row) throw new Error("insert returned no row");
  return row;
}

export async function listWebhookEndpoints(
  db: StorageDb,
  orgId: string,
  query: WebhookEndpointListQuery,
): Promise<Page<WebhookEndpoint>> {
  const rows = await db
    .select()
    .from(webhookEndpoints)
    .where(
      and(
        eq(webhookEndpoints.orgId, orgId),
        query.cursor ? cursorCondition(webhookEndpoints, query.cursor) : undefined,
      ),
    )
    .orderBy(...cursorOrder(webhookEndpoints))
    .limit(query.limit + 1);
  return page(rows, query.limit);
}

export async function updateWebhookEndpoint(
  db: StorageDb,
  orgId: string,
  id: string,
  patch: {
    url?: string | undefined;
    active?: boolean | undefined;
    events?: WebhookEventType[] | undefined;
  },
): Promise<WebhookEndpoint | null> {
  const changes: { url?: string; active?: boolean; events?: WebhookEventType[] } = {};
  if (patch.url !== undefined) changes.url = patch.url;
  if (patch.active !== undefined) changes.active = patch.active;
  if (patch.events !== undefined) changes.events = [...new Set(patch.events)];
  const [row] = await db
    .update(webhookEndpoints)
    .set(changes)
    .where(and(eq(webhookEndpoints.id, id), eq(webhookEndpoints.orgId, orgId)))
    .returning();
  return row ?? null;
}

export async function deleteWebhookEndpoint(
  db: StorageDb,
  orgId: string,
  id: string,
): Promise<boolean> {
  const deleted = await db
    .delete(webhookEndpoints)
    .where(and(eq(webhookEndpoints.id, id), eq(webhookEndpoints.orgId, orgId)))
    .returning({ id: webhookEndpoints.id });
  return deleted.length === 1;
}

export async function listWebhookDeliveries(
  db: StorageDb,
  orgId: string,
  query: WebhookDeliveryListQuery,
): Promise<Page<WebhookDelivery>> {
  const rows = await db
    .select()
    .from(webhookDeliveries)
    .where(
      and(
        eq(webhookDeliveries.orgId, orgId),
        query.endpointId ? eq(webhookDeliveries.endpointId, query.endpointId) : undefined,
        query.status ? eq(webhookDeliveries.status, query.status) : undefined,
        query.cursor ? cursorCondition(webhookDeliveries, query.cursor) : undefined,
      ),
    )
    .orderBy(...cursorOrder(webhookDeliveries))
    .limit(query.limit + 1);
  return page(rows, query.limit);
}
