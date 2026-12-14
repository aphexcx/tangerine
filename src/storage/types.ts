import type { StorageDb } from "../db/client.js";

export type {
  ApiKey,
  AuditEntry,
  Call,
  CallTurn,
  Document,
  IdempotencyKey,
  Organization,
  PmsConnection,
  Property,
  Resident,
  ResidentPhone,
  SmsNumber,
  Triage,
  Unit,
  WebhookDelivery,
  WebhookEndpoint,
  WorkOrder,
  WorkOrderNote,
} from "../db/schema.js";

export type { StorageDb };

export type ListQuery = { limit: number; cursor?: string | undefined };

export type Page<T> = { items: T[]; nextCursor: string | null };
