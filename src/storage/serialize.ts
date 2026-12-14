import type { z } from "@hono/zod-openapi";
import { allowedEvents as allowedCallReviewEvents } from "../calls/call-review-lifecycle.js";
import type {
  CallSchema,
  CallTurnSchema,
  DocumentSchema,
  DocumentSummarySchema,
  OrganizationSchema,
  PropertySchema,
  ResidentSchema,
  TriageSchema,
  UnitSchema,
  WebhookDeliverySchema,
  WebhookEndpointSchema,
  WorkOrderSchema,
} from "../http/schemas.js";
import type {
  ApiKey,
  AuditEntry,
  Call,
  CallTurn,
  Document,
  Organization,
  Property,
  Resident,
  Triage,
  Unit,
  WebhookDelivery,
  WebhookEndpoint,
  WorkOrder,
} from "./types.js";

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

export function organizationToJson(row: Organization): z.infer<typeof OrganizationSchema> {
  return {
    id: row.id,
    name: row.name,
    callerRecognition: row.callerRecognition,
    recordingDisclosureEnabled: row.recordingDisclosureEnabled,
    recordingDisclosureText: row.recordingDisclosureText,
    createdAt: row.createdAt.toISOString(),
  };
}

export function apiKeyToJson(row: ApiKey) {
  return {
    id: row.id,
    orgId: row.orgId,
    name: row.name,
    prefix: row.prefix,
    scopes: row.scopes,
    propertyIds: row.propertyIds,
    expiresAt: iso(row.expiresAt),
    lastUsedAt: iso(row.lastUsedAt),
    createdAt: row.createdAt.toISOString(),
    revokedAt: iso(row.revokedAt),
  };
}

export function auditToJson(row: AuditEntry) {
  return {
    ...row,
    createdAt: row.createdAt.toISOString(),
  };
}

export function propertyToJson(row: Property): z.infer<typeof PropertySchema> {
  return { ...row, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
}

export function unitToJson(row: Unit): z.infer<typeof UnitSchema> {
  return { ...row, createdAt: row.createdAt.toISOString() };
}

export function residentToJson(row: Resident): z.infer<typeof ResidentSchema> {
  return { ...row, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
}

export function documentToJson(row: Document): z.infer<typeof DocumentSchema> {
  return { ...row, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
}

export function documentSummaryToJson(
  row: Omit<Document, "content">,
): z.infer<typeof DocumentSummarySchema> {
  return { ...row, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
}

export function callToJson(row: Call): z.infer<typeof CallSchema> {
  const {
    lookupEvidence: _lookupEvidence,
    historyBoundary: _historyBoundary,
    identityEpoch: _identityEpoch,
    sessionConfigSnapshot: _sessionConfigSnapshot,
    statedLeasingPreferences: _statedLeasingPreferences,
    ...publicRow
  } = row;
  return {
    ...publicRow,
    reviewAllowedEvents: allowedCallReviewEvents(row.reviewState),
    reviewRefusalReason: null,
    triageNextAttemptAt: iso(row.triageNextAttemptAt),
    startedAt: row.startedAt.toISOString(),
    endedAt: iso(row.endedAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function callTurnToJson(row: CallTurn): z.infer<typeof CallTurnSchema> {
  return { ...row, createdAt: row.createdAt.toISOString() };
}

/** `confidence` is a numeric column, which SQLite stores as a real. */
export function triageToJson(row: Triage): z.infer<typeof TriageSchema> {
  return {
    id: row.id,
    orgId: row.orgId,
    callId: row.callId,
    propertyId: row.propertyId,
    category: row.category,
    urgency: row.urgency,
    responsibility: row.responsibility,
    summary: row.summary,
    recommendedAction: row.recommendedAction,
    requiresVendor: row.requiresVendor,
    vendorTrade: row.vendorTrade,
    citations: row.citations,
    confidence: Number(row.confidence),
    model: row.model,
    createdAt: row.createdAt.toISOString(),
  };
}

export function workOrderToJson(row: WorkOrder): z.infer<typeof WorkOrderSchema> {
  return {
    id: row.id,
    orgId: row.orgId,
    propertyId: row.propertyId,
    unitId: row.unitId,
    residentId: row.residentId,
    callId: row.callId,
    triageId: row.triageId,
    status: row.status,
    priority: row.priority,
    category: row.category,
    title: row.title,
    description: row.description,
    externalRef: row.externalRef,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function webhookEndpointToJson(row: WebhookEndpoint): z.infer<typeof WebhookEndpointSchema> {
  return {
    id: row.id,
    orgId: row.orgId,
    url: row.url,
    events: row.events,
    active: row.active,
    createdAt: row.createdAt.toISOString(),
  };
}

export function webhookDeliveryToJson(row: WebhookDelivery): z.infer<typeof WebhookDeliverySchema> {
  return {
    ...row,
    nextAttemptAt: row.nextAttemptAt.toISOString(),
    deliveredAt: iso(row.deliveredAt),
    createdAt: row.createdAt.toISOString(),
  };
}
