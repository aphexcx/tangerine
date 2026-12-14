import { relations, sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  real,
  type SQLiteColumn,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { HandoffReason } from "../agent/types.js";
import { leadNameKeySql } from "./lead-name.js";

/**
 * SQLite has no UUID type and no `gen_random_uuid()`. The default builds a v4-shaped id in SQL so
 * that rows written by a trigger or by hand get one too, and Drizzle's insert type stays optional.
 */
const uuidDefault = sql`(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))))`;

const id = () => text("id").primaryKey().default(uuidDefault);

/** Unix epoch milliseconds, which is what a JS Date round-trips through exactly. */
const epochMs = sql`(cast(unixepoch('subsec') * 1000 as integer))`;

export const managedWriteNonces = sqliteTable("managed_write_nonces", {
  jti: text("jti").primaryKey(),
  expiresAt: integer("expires_at").notNull(),
});

const createdAt = () => integer("created_at", { mode: "timestamp_ms" }).notNull().default(epochMs);
const updatedAt = () =>
  integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .default(epochMs)
    .$onUpdate(() => new Date());

const oneOf = (name: string, column: SQLiteColumn, values: readonly string[]) =>
  check(
    name,
    sql`${column} in (${sql.join(
      values.map((value) => sql.raw(`'${value}'`)),
      sql`, `,
    )})`,
  );

export const callStatuses = [
  "in_progress",
  "completed",
  "failed",
  "busy",
  "no_answer",
  "canceled",
] as const;
export type CallStatus = (typeof callStatuses)[number];

export const callProviders = ["twilio", "retell", "telnyx", "web"] as const;
export type CallProvider = (typeof callProviders)[number];

export const callChannels = ["voice", "sms", "web_chat"] as const;
export type CallChannel = (typeof callChannels)[number];

export const callDirections = ["inbound", "outbound"] as const;

export const triageStatuses = ["pending", "running", "completed", "failed", "skipped"] as const;
export type TriageStatus = (typeof triageStatuses)[number];
export const callReviewStates = ["unreviewed", "reviewed"] as const;

export const turnRoles = ["caller", "agent", "system", "tool"] as const;
export type TurnRole = (typeof turnRoles)[number];

export const documentKinds = [
  "policy",
  "lease",
  "vendor_list",
  "emergency_procedure",
  "faq",
  "other",
] as const;
export type DocumentKind = (typeof documentKinds)[number];

export const issueCategories = [
  "plumbing",
  "electrical",
  "hvac",
  "appliance",
  "pest",
  "structural",
  "locks_access",
  "safety",
  "noise_neighbor",
  "billing",
  "other",
] as const;
export type IssueCategory = (typeof issueCategories)[number];

export const urgencies = ["emergency", "urgent", "routine", "informational"] as const;
export type Urgency = (typeof urgencies)[number];

export const responsibilities = ["landlord", "tenant", "unclear"] as const;
export type Responsibility = (typeof responsibilities)[number];

export const workOrderStatuses = [
  "open",
  "assigned",
  "in_progress",
  "resolved",
  "canceled",
] as const;
export type WorkOrderStatus = (typeof workOrderStatuses)[number];

export const webhookDeliveryStatuses = ["pending", "delivered", "failed"] as const;
export type WebhookDeliveryStatus = (typeof webhookDeliveryStatuses)[number];

export const callerRecognitionModes = ["off", "greet_first_name"] as const;
export const workflowSelectors = ["model", "router", "routing_check"] as const;
export const modelRequestPurposes = [
  "answer",
  "speculative",
  "opening_router",
  "emergency_check",
] as const;
export type ModelRequestPurpose = (typeof modelRequestPurposes)[number];
export const modelRequestOutcomes = ["ok", "error", "aborted", "discarded"] as const;
export type ModelRequestOutcome = (typeof modelRequestOutcomes)[number];
export const modelUsageStatuses = ["complete", "partial", "absent"] as const;
export type WorkflowSelector = (typeof workflowSelectors)[number];
export type CallerRecognitionMode = (typeof callerRecognitionModes)[number];

export const phoneTypes = ["mobile", "home", "work", "other"] as const;
export type PhoneType = (typeof phoneTypes)[number];

export const phoneSources = ["primary", "additional"] as const;

export const pmsEntities = ["property", "unit", "resident", "work_order"] as const;
export type PmsEntity = (typeof pmsEntities)[number];

export const pmsConnectionStatuses = ["active", "auth_failed", "paused", "disconnected"] as const;
export type PmsConnectionStatus = (typeof pmsConnectionStatuses)[number];

export const WEBHOOK_EVENT_TYPES = [
  "call.completed",
  "call.triaged",
  "work_order.created",
  "work_order.updated",
  "work_order.note_added",
  "work_order.unit_linked",
  "conversation.completed",
  "conversation.triaged",
  "office_message.created",
  "lead.created",
  "lead.updated",
  "tour.booked",
  "tour.rescheduled",
  "tour.cancelled",
  "tour.completed",
  "tour.updated",
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export const EVENT_TYPES = [
  ...WEBHOOK_EVENT_TYPES,
  "approval.requested",
  "approval.decided",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const organizations = sqliteTable(
  "organizations",
  {
    id: id(),
    name: text("name").notNull(),
    callerRecognition: text("caller_recognition", { enum: callerRecognitionModes })
      .notNull()
      .default("off"),
    recordingDisclosureEnabled: integer("recording_disclosure_enabled", { mode: "boolean" })
      .notNull()
      .default(true),
    recordingDisclosureText: text("recording_disclosure_text"),
    createdAt: createdAt(),
  },
  (t) => [
    oneOf("organizations_caller_recognition_check", t.callerRecognition, callerRecognitionModes),
  ],
);

export const apiScopes = ["read", "write", "admin"] as const;
export type ApiScope = (typeof apiScopes)[number];

export const apiKeys = sqliteTable(
  "api_keys",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    prefix: text("prefix").notNull(),
    keyHash: text("key_hash").notNull(),
    scopes: text("scopes", { mode: "json" })
      .$type<ApiScope[]>()
      .notNull()
      .default(["read", "write"]),
    propertyIds: text("property_ids", { mode: "json" }).$type<string[] | null>(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  },
  (t) => [uniqueIndex("api_keys_key_hash_idx").on(t.keyHash)],
);

export const serviceGenerations = sqliteTable(
  "service_generations",
  {
    orgId: text("org_id")
      .primaryKey()
      .notNull()
      .references(() => organizations.id),
    generation: integer("generation").notNull(),
  },
  (t) => [check("service_generations_positive", sql`${t.generation} > 0`)],
);

export const serviceIssuances = sqliteTable(
  "service_issuances",
  {
    operationId: text("operation_id").primaryKey().notNull(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id),
    generation: integer("generation").notNull(),
    scopes: text("scopes").notNull(),
    keyId: text("key_id").references(() => apiKeys.id),
    keyHash: text("key_hash"),
    receiptDir: text("receipt_dir").notNull(),
    cleaned: integer("cleaned").notNull().default(0),
  },
  (t) => [uniqueIndex("service_issuances_key_id_idx").on(t.keyId)],
);

export const AUDIT_OUTCOMES = ["ok", "error", "pending"] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

export const auditLog = sqliteTable(
  "audit_log",
  {
    id: id(),
    orgId: text("org_id").references(() => organizations.id, { onDelete: "cascade" }),
    surface: text("surface").notNull(),
    principal: text("principal").notNull(),
    keyId: text("key_id"),
    operationId: text("operation_id").notNull(),
    risk: text("risk").notNull(),
    targetIds: text("target_ids", { mode: "json" }).$type<string[]>(),
    outcome: text("outcome", { enum: AUDIT_OUTCOMES }).notNull(),
    statusCode: integer("status_code"),
    errorCode: text("error_code"),
    idempotencyKey: text("idempotency_key"),
    approvalId: text("approval_id"),
    requestId: text("request_id"),
    ip: text("ip"),
    detail: text("detail", { mode: "json" }).$type<Record<string, unknown>>(),
    createdAt: createdAt(),
  },
  (t) => [
    index("audit_log_org_created_idx").on(t.orgId, t.createdAt, t.id),
    index("audit_log_operation_idx").on(t.operationId, t.createdAt),
    index("audit_log_principal_idx").on(t.principal, t.createdAt),
  ],
);

export const idempotencyKeys = sqliteTable(
  "idempotency_keys",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    operationId: text("operation_id").notNull(),
    keyId: text("key_id"),
    requestHash: text("request_hash").notNull(),
    statusCode: integer("status_code").notNull(),
    response: text("response").notNull(),
    createdAt: createdAt(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [uniqueIndex("idempotency_keys_org_key_idx").on(t.orgId, t.key)],
);

export const properties = sqliteTable(
  "properties",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    address: text("address").notNull(),
    phoneNumber: text("phone_number"),
    timezone: text("timezone").notNull().default("America/New_York"),
    emergencyContactPhone: text("emergency_contact_phone"),
    fireSafetyNoticeEnabled: integer("fire_safety_notice_enabled", { mode: "boolean" })
      .notNull()
      .default(true),
    fireSafetyNoticeText: text("fire_safety_notice_text"),
    notes: text("notes"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("properties_phone_number_idx").on(t.phoneNumber),
    index("properties_org_created_idx").on(t.orgId, t.createdAt, t.id),
  ],
);

export const units = sqliteTable(
  "units",
  {
    id: id(),
    propertyId: text("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("units_property_label_idx").on(t.propertyId, t.label)],
);

export const listings = sqliteTable(
  "listings",
  {
    id: text("id").notNull().default(uuidDefault),
    propertyId: text("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    unitId: text("unit_id").references(() => units.id, { onDelete: "set null" }),
    data: text("data", { mode: "json" }).notNull().$type<Record<string, unknown>>(),
    updatedAt: updatedAt(),
    confirmedAt: integer("confirmed_at", { mode: "timestamp_ms" }).notNull().default(epochMs),
  },
  (t) => [primaryKey({ columns: [t.propertyId, t.id] })],
);

export const propertyFacts = sqliteTable("property_facts", {
  propertyId: text("property_id")
    .primaryKey()
    .references(() => properties.id, { onDelete: "cascade" }),
  data: text("data", { mode: "json" }).notNull().$type<Record<string, unknown>>(),
  updatedAt: updatedAt(),
});

export const tourSettings = sqliteTable("tour_settings", {
  propertyId: text("property_id")
    .primaryKey()
    .references(() => properties.id, { onDelete: "cascade" }),
  data: text("data", { mode: "json" }).notNull().$type<Record<string, unknown>>(),
  updatedAt: updatedAt(),
});

export const tourFeeds = sqliteTable("tour_feeds", {
  propertyId: text("property_id")
    .primaryKey()
    .references(() => properties.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
});

export const residents = sqliteTable(
  "residents",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    unitId: text("unit_id").references(() => units.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    firstName: text("first_name"),
    phone: text("phone"),
    email: text("email"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("residents_org_phone_idx").on(t.orgId, t.phone),
    index("residents_org_created_idx").on(t.orgId, t.createdAt, t.id),
  ],
);

export const residentImportRows = sqliteTable(
  "resident_import_rows",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    importId: text("import_id").notNull(),
    propertyId: text("property_id"),
    rowKey: text("row_key").notNull(),
    requestHash: text("request_hash").notNull(),
    status: text("status").notNull(),
    residentId: text("resident_id"),
    error: text("error"),
  },
  (t) => [uniqueIndex("resident_import_rows_key_idx").on(t.orgId, t.importId, t.rowKey)],
);

export const residentPhones = sqliteTable(
  "resident_phones",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    residentId: text("resident_id")
      .notNull()
      .references(() => residents.id, { onDelete: "cascade" }),
    e164: text("e164").notNull(),
    type: text("type", { enum: phoneTypes }).notNull().default("other"),
    source: text("source", { enum: phoneSources }).notNull(),
    recognitionSuppressedAt: integer("recognition_suppressed_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("resident_phones_resident_e164_idx").on(t.residentId, t.e164),
    index("resident_phones_org_e164_idx").on(t.orgId, t.e164),
    oneOf("resident_phones_type_check", t.type, phoneTypes),
    oneOf("resident_phones_source_check", t.source, phoneSources),
  ],
);

export const documents = sqliteTable(
  "documents",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    propertyId: text("property_id").references(() => properties.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    kind: text("kind", { enum: documentKinds }).notNull().default("other"),
    content: text("content").notNull(),
    isPublic: integer("is_public", { mode: "boolean" }).notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("documents_org_property_idx").on(t.orgId, t.propertyId),
    index("documents_org_created_idx").on(t.orgId, t.createdAt, t.id),
    oneOf("documents_kind_check", t.kind, documentKinds),
  ],
);

export const documentChunks = sqliteTable(
  "document_chunks",
  {
    /**
     * The rowid alias the FTS5 index points at. It has to be an INTEGER PRIMARY KEY: a plain
     * rowid is not stable across `VACUUM`, and the external-content index would then read the
     * wrong row. The public id stays the text one.
     */
    chunkNo: integer("chunk_no").primaryKey({ autoIncrement: true }),
    id: text("id").notNull().default(uuidDefault).unique(),
    documentId: text("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    propertyId: text("property_id").references(() => properties.id, { onDelete: "cascade" }),
    ord: integer("ord").notNull(),
    content: text("content").notNull(),
  },
  (t) => [
    index("document_chunks_org_property_idx").on(t.orgId, t.propertyId),
    uniqueIndex("document_chunks_document_ord_idx").on(t.documentId, t.ord),
  ],
);

export const smsNumbers = sqliteTable(
  "sms_numbers",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    propertyId: text("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    e164: text("e164").notNull(),
    provider: text("provider", { enum: callProviders }).notNull().default("telnyx"),
    messagingProfileId: text("messaging_profile_id"),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("sms_numbers_e164_idx").on(t.e164),
    index("sms_numbers_org_property_idx").on(t.orgId, t.propertyId),
    oneOf("sms_numbers_provider_check", t.provider, callProviders),
  ],
);

export const calls = sqliteTable(
  "calls",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    propertyId: text("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    unitId: text("unit_id").references(() => units.id, { onDelete: "set null" }),
    residentId: text("resident_id").references(() => residents.id, { onDelete: "set null" }),
    pmsIdentityStamp: text("pms_identity_stamp"),
    lookupEvidence: text("lookup_evidence"),
    lookupAttempts: integer("lookup_attempts").notNull().default(0),
    historyBoundary: text("history_boundary"),
    identityEpoch: text("identity_epoch"),
    sessionConfigSnapshot: text("session_config_snapshot"),
    statedLeasingPreferences: text("stated_leasing_preferences", { mode: "json" }).$type<{
      bedrooms?: number | undefined;
      budget?: number | undefined;
      moveInDate?: string | undefined;
    }>(),
    recognizedResidentId: text("recognized_resident_id").references(() => residents.id, {
      onDelete: "set null",
    }),
    recognitionRejected: integer("recognition_rejected", { mode: "boolean" })
      .notNull()
      .default(false),
    twilioCallSid: text("twilio_call_sid"),
    provider: text("provider", { enum: callProviders }).notNull().default("twilio"),
    providerCallId: text("provider_call_id").notNull(),
    channel: text("channel", { enum: callChannels }).notNull().default("voice"),
    smsNumberId: text("sms_number_id").references(() => smsNumbers.id, { onDelete: "set null" }),
    fromNumber: text("from_number"),
    toNumber: text("to_number"),
    direction: text("direction", { enum: callDirections }).notNull().default("inbound"),
    status: text("status", { enum: callStatuses }).notNull().default("in_progress"),
    triageStatus: text("triage_status", { enum: triageStatuses }).notNull().default("pending"),
    reviewState: text("review_state", { enum: callReviewStates }).notNull().default("unreviewed"),
    triageAttempts: integer("triage_attempts").notNull().default(0),
    triageNextAttemptAt: integer("triage_next_attempt_at", { mode: "timestamp_ms" }),
    triageError: text("triage_error"),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull().default(epochMs),
    lastActivityAt: integer("last_activity_at", { mode: "timestamp_ms" })
      .notNull()
      .default(epochMs),
    endedAt: integer("ended_at", { mode: "timestamp_ms" }),
    durationSeconds: integer("duration_seconds"),
    recordingSid: text("recording_sid"),
    recordingUrl: text("recording_url"),
    handoffReason: text("handoff_reason").$type<HandoffReason>(),
    handoffData: text("handoff_data", { mode: "json" }).$type<Record<string, unknown>>(),
    pendingEmergencyCallback: integer("pending_emergency_callback", { mode: "boolean" })
      .notNull()
      .default(false),
    generationLeaseId: text("generation_lease_id"),
    generationLeaseExpiresAt: integer("generation_lease_expires_at", { mode: "timestamp_ms" }),
    summary: text("summary"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("calls_twilio_call_sid_idx").on(t.twilioCallSid),
    uniqueIndex("calls_provider_call_id_idx").on(t.provider, t.providerCallId),
    check("calls_provider_id_nonempty", sql`length(trim(${t.providerCallId})) > 0`),
    check(
      "calls_provider_identity",
      sql`(${t.provider} = 'twilio' AND ${t.twilioCallSid} IS NOT NULL AND ${t.providerCallId} = ${t.twilioCallSid}) OR (${t.provider} <> 'twilio' AND ${t.twilioCallSid} IS NULL)`,
    ),
    check(
      "calls_number_identity",
      sql`(${t.channel} = 'web_chat' AND ${t.fromNumber} IS NULL AND ${t.toNumber} IS NULL) OR (${t.channel} <> 'web_chat' AND ${t.fromNumber} IS NOT NULL AND ${t.toNumber} IS NOT NULL)`,
    ),
    oneOf("calls_provider_check", t.provider, callProviders),
    oneOf("calls_channel_check", t.channel, callChannels),
    oneOf("calls_direction_check", t.direction, callDirections),
    oneOf("calls_status_check", t.status, callStatuses),
    oneOf("calls_triage_status_check", t.triageStatus, triageStatuses),
    index("calls_org_started_idx").on(t.orgId, t.startedAt),
    index("calls_org_created_idx").on(t.orgId, t.createdAt, t.id),
    index("calls_triage_pending_idx").on(t.triageStatus, t.triageNextAttemptAt),
    index("calls_text_idle_idx").on(t.channel, t.status, t.lastActivityAt),
    index("calls_usage_idx")
      .on(t.updatedAt, t.id)
      .where(sql`${t.status} <> 'in_progress' AND ${t.endedAt} IS NOT NULL`),
    uniqueIndex("calls_sms_open_idx")
      .on(t.smsNumberId, t.fromNumber)
      .where(sql`${t.channel} = 'sms' AND ${t.status} = 'in_progress'`),
  ],
);

export const callInitializations = sqliteTable("call_initializations", {
  callId: text("call_id")
    .primaryKey()
    .references(() => calls.id, { onDelete: "cascade" }),
  owner: text("owner").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
});

export const callSessionAnchors = sqliteTable("call_session_anchors", {
  callId: text("call_id")
    .primaryKey()
    .references(() => calls.id, { onDelete: "cascade" }),
});

export const callWorkflows = sqliteTable("call_workflows", {
  callId: text("call_id")
    .primaryKey()
    .references(() => calls.id, { onDelete: "cascade" }),
  workflowId: text("workflow_id").notNull(),
});

export const callWorkflowSwitches = sqliteTable(
  "call_workflow_switches",
  {
    id: id(),
    callId: text("call_id")
      .notNull()
      .references(() => calls.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    fromWorkflowId: text("from_workflow_id"),
    toWorkflowId: text("to_workflow_id").notNull(),
    turnIndex: integer("turn_index").notNull(),
    selectedBy: text("selected_by", { enum: workflowSelectors }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("call_workflow_switches_call_seq_idx").on(t.callId, t.seq)],
);

export const callEmergencyIntents = sqliteTable("call_emergency_intents", {
  callId: text("call_id")
    .primaryKey()
    .references(() => calls.id, { onDelete: "cascade" }),
  emergencyType: text("emergency_type").notNull(),
});

export const callWorkflowLookupFailures = sqliteTable(
  "call_workflow_lookup_failures",
  {
    callId: text("call_id")
      .notNull()
      .references(() => calls.id, { onDelete: "cascade" }),
    attempt: integer("attempt").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.callId, t.attempt] }),
    check("call_workflow_lookup_failure_attempt_check", sql`${t.attempt} in (1, 2)`),
  ],
);

export const callTurns = sqliteTable(
  "call_turns",
  {
    id: id(),
    callId: text("call_id")
      .notNull()
      .references(() => calls.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    role: text("role", { enum: turnRoles }).notNull(),
    content: text("content").notNull(),
    lang: text("lang"),
    interrupted: integer("interrupted", { mode: "boolean" }).notNull().default(false),
    toolName: text("tool_name"),
    toolInput: text("tool_input", { mode: "json" }).$type<Record<string, unknown>>(),
    toolOutput: text("tool_output", { mode: "json" }).$type<unknown>(),
    durationMs: integer("duration_ms"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("call_turns_call_seq_idx").on(t.callId, t.seq),
    index("call_turns_timed_idx").on(t.callId).where(sql`${t.durationMs} IS NOT NULL`),
    oneOf("call_turns_role_check", t.role, turnRoles),
  ],
);

export const callModelRequests = sqliteTable(
  "call_model_requests",
  {
    id: id(),
    callId: text("call_id")
      .notNull()
      .references(() => calls.id, { onDelete: "cascade" }),
    responseId: integer("response_id"),
    iteration: integer("iteration"),
    purpose: text("purpose", { enum: modelRequestPurposes }).notNull(),
    raceId: text("race_id"),
    used: integer("used", { mode: "boolean" }).notNull(),
    model: text("model").notNull(),
    workflowId: text("workflow_id"),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    startMs: integer("start_ms").notNull(),
    firstEventMs: integer("first_event_ms"),
    firstTextMs: integer("first_text_ms"),
    endMs: integer("end_ms").notNull(),
    outcome: text("outcome", { enum: modelRequestOutcomes }).notNull(),
    stopReason: text("stop_reason"),
    retries: integer("retries"),
    spokenChars: integer("spoken_chars"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    cacheReadTokens: integer("cache_read_tokens"),
    cacheWriteTokens: integer("cache_write_tokens"),
    usageStatus: text("usage_status", { enum: modelUsageStatuses }).notNull(),
    providerRequestId: text("provider_request_id"),
    createdAt: createdAt(),
  },
  (t) => [
    index("call_model_requests_call_started_idx").on(t.callId, t.startedAt),
    oneOf("call_model_requests_purpose_check", t.purpose, modelRequestPurposes),
    oneOf("call_model_requests_outcome_check", t.outcome, modelRequestOutcomes),
    oneOf("call_model_requests_usage_status_check", t.usageStatus, modelUsageStatuses),
  ],
);

export const smsInboundIds = sqliteTable(
  "sms_inbound_ids",
  {
    provider: text("provider").notNull(),
    providerMessageId: text("provider_message_id").notNull(),
  },
  (t) => [uniqueIndex("sms_inbound_ids_provider_id_idx").on(t.provider, t.providerMessageId)],
);

export const channelMessages = sqliteTable(
  "channel_messages",
  {
    id: id(),
    localId: text("local_id").notNull(),
    callId: text("call_id")
      .notNull()
      .references(() => calls.id, { onDelete: "cascade" }),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    provider: text("provider", { enum: callProviders }).notNull(),
    providerMessageId: text("provider_message_id"),
    direction: text("direction").notNull(),
    fromNumber: text("from_number"),
    toNumber: text("to_number"),
    body: text("body"),
    media: text("media", { mode: "json" }).$type<unknown[]>().notNull().default([]),
    status: text("status").notNull(),
    errorCode: text("error_code"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("channel_messages_local_id_idx").on(t.localId),
    uniqueIndex("channel_messages_provider_id_idx")
      .on(t.provider, t.providerMessageId)
      .where(sql`${t.providerMessageId} IS NOT NULL`),
    index("channel_messages_call_idx").on(t.callId),
    oneOf("channel_messages_provider_check", t.provider, callProviders),
  ],
);

export const smsSuppressions = sqliteTable(
  "sms_suppressions",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    e164: text("e164").notNull(),
    status: text("status").notNull(),
    source: text("source").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("sms_suppressions_org_number_idx").on(t.orgId, t.e164)],
);

export const smsOptOuts = sqliteTable(
  "sms_opt_outs",
  {
    id: id(),
    smsNumberId: text("sms_number_id")
      .notNull()
      .references(() => smsNumbers.id, { onDelete: "cascade" }),
    e164: text("e164").notNull(),
    status: text("status").notNull(),
    source: text("source").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("sms_opt_outs_number_e164_idx").on(t.smsNumberId, t.e164)],
);

export const widgetKeys = sqliteTable(
  "widget_keys",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    propertyId: text("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    prefix: text("prefix").notNull(),
    keyHash: text("key_hash").notNull(),
    allowedOrigins: text("allowed_origins", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default([]),
    branding: text("branding", { mode: "json" })
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    createdAt: createdAt(),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("widget_keys_key_hash_idx").on(t.keyHash),
    index("widget_keys_org_property_idx").on(t.orgId, t.propertyId),
  ],
);

export const widgetSessions = sqliteTable(
  "widget_sessions",
  {
    id: id(),
    callId: text("call_id")
      .notNull()
      .references(() => calls.id, { onDelete: "cascade" }),
    keyId: text("key_id")
      .notNull()
      .references(() => widgetKeys.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    origin: text("origin").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }).notNull().default(epochMs),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("widget_sessions_token_hash_idx").on(t.tokenHash),
    index("widget_sessions_call_idx").on(t.callId),
  ],
);

export type ChannelMessage = typeof channelMessages.$inferSelect;
export type SmsNumber = typeof smsNumbers.$inferSelect;
export type SmsSuppression = typeof smsSuppressions.$inferSelect;
export type SmsOptOut = typeof smsOptOuts.$inferSelect;
export type WidgetKey = typeof widgetKeys.$inferSelect;
export type WidgetSession = typeof widgetSessions.$inferSelect;

export type TriageCitation = { documentId: string; chunkId: string; quote: string };

export const triages = sqliteTable(
  "triages",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").references(() => calls.id, { onDelete: "cascade" }),
    propertyId: text("property_id").references(() => properties.id, { onDelete: "set null" }),
    category: text("category", { enum: issueCategories }).notNull(),
    urgency: text("urgency", { enum: urgencies }).notNull(),
    responsibility: text("responsibility", { enum: responsibilities }).notNull(),
    summary: text("summary").notNull(),
    recommendedAction: text("recommended_action").notNull(),
    requiresVendor: integer("requires_vendor", { mode: "boolean" }).notNull().default(false),
    vendorTrade: text("vendor_trade"),
    citations: text("citations", { mode: "json" }).$type<TriageCitation[]>().notNull().default([]),
    confidence: real("confidence").notNull(),
    model: text("model").notNull(),
    raw: text("raw", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("triages_org_created_idx").on(t.orgId, t.createdAt),
    index("triages_org_call_idx").on(t.orgId, t.callId),
    oneOf("triages_category_check", t.category, issueCategories),
    oneOf("triages_urgency_check", t.urgency, urgencies),
    oneOf("triages_responsibility_check", t.responsibility, responsibilities),
  ],
);

export const workOrderEmergencyRank = sql.raw(
  "case when priority = 'emergency' then 0 when status in ('open', 'assigned', 'in_progress') then 1 else 2 end",
);

export const workOrders = sqliteTable(
  "work_orders",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    propertyId: text("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    unitId: text("unit_id").references(() => units.id, { onDelete: "set null" }),
    residentId: text("resident_id").references(() => residents.id, { onDelete: "set null" }),
    callId: text("call_id").references(() => calls.id, { onDelete: "set null" }),
    triageId: text("triage_id").references(() => triages.id, { onDelete: "set null" }),
    status: text("status", { enum: workOrderStatuses }).notNull().default("open"),
    priority: text("priority", { enum: urgencies }).notNull().default("routine"),
    category: text("category", { enum: issueCategories }).notNull().default("other"),
    title: text("title").notNull(),
    description: text("description").notNull(),
    externalRef: text("external_ref"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("work_orders_org_status_idx").on(t.orgId, t.status),
    index("work_orders_org_created_idx").on(t.orgId, t.createdAt, t.id),
    index("work_orders_org_emergency_idx").on(
      t.orgId,
      workOrderEmergencyRank,
      sql`${t.createdAt} desc`,
      sql`${t.id} desc`,
    ),
    index("work_orders_call_idx").on(t.callId),
    oneOf("work_orders_status_check", t.status, workOrderStatuses),
    oneOf("work_orders_priority_check", t.priority, urgencies),
    oneOf("work_orders_category_check", t.category, issueCategories),
  ],
);

export const officeMessageIdentityStatuses = ["verified", "unverified"] as const;
export type OfficeMessageDetail = {
  label: string;
  type: "text" | "phone" | "date" | "number";
  value: string | number;
};

export const leadStatuses = [
  "new",
  "contacted",
  "tour_booked",
  "applied",
  "leased",
  "lost",
] as const;

export const leads = sqliteTable(
  "leads",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    propertyId: text("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    phone: text("phone").notNull(),
    email: text("email"),
    moveInDate: text("move_in_date"),
    bedrooms: real("bedrooms"),
    budget: integer("budget"),
    pets: text("pets"),
    leaseLength: text("lease_length"),
    source: text("source"),
    questions: text("questions", { mode: "json" }).$type<string[]>().notNull().default([]),
    notes: text("notes"),
    consent: integer("consent", { mode: "boolean" }),
    consentWording: text("consent_wording"),
    consentAt: integer("consent_at", { mode: "timestamp_ms" }),
    summary: text("summary"),
    nextStep: text("next_step"),
    createdCallId: text("created_call_id").references(() => calls.id, { onDelete: "set null" }),
    status: text("status", { enum: leadStatuses }).notNull().default("new"),
    lostReason: text("lost_reason"),
    lastActivityAt: integer("last_activity_at", { mode: "timestamp_ms" })
      .notNull()
      .default(epochMs),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("leads_org_property_activity_idx").on(t.orgId, t.propertyId, t.lastActivityAt),
    index("leads_org_activity_id_idx").on(t.orgId, t.lastActivityAt, t.id),
    uniqueIndex("leads_open_phone_name_idx")
      .on(t.orgId, t.propertyId, t.phone, leadNameKeySql(t.name))
      .where(sql`${t.status} not in ('leased', 'lost')`),
    oneOf("leads_status_check", t.status, leadStatuses),
    check(
      "leads_lost_reason_check",
      sql`(${t.status} = 'lost' and ${t.lostReason} is not null and length(trim(${t.lostReason})) > 0) or (${t.status} != 'lost' and ${t.lostReason} is null)`,
    ),
  ],
);

export const leadEvents = sqliteTable(
  "lead_events",
  {
    id: id(),
    leadId: text("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["call", "note", "status", "tour"] }).notNull(),
    callId: text("call_id").references(() => calls.id, { onDelete: "set null" }),
    tourCallId: text("tour_call_id").references(() => calls.id, { onDelete: "set null" }),
    body: text("body"),
    status: text("status", { enum: leadStatuses }),
    summaryPending: integer("summary_pending", { mode: "boolean" }).notNull().default(false),
    summaryRetryAt: integer("summary_retry_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("lead_events_lead_created_idx").on(t.leadId, t.createdAt),
    uniqueIndex("lead_events_call_idx").on(t.leadId, t.callId),
  ],
);

export const tours = sqliteTable(
  "tours",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    propertyId: text("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    leadId: text("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    listingId: text("listing_id"),
    startAt: integer("start_at", { mode: "timestamp_ms" }).notNull(),
    endAt: integer("end_at", { mode: "timestamp_ms" }).notNull(),
    timezone: text("timezone").notNull(),
    status: text("status", { enum: ["booked", "completed", "cancelled", "no_show"] })
      .notNull()
      .default("booked"),
    guide: text("guide"),
    notes: text("notes"),
    sourceCallId: text("source_call_id").references(() => calls.id, { onDelete: "set null" }),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("tours_property_start_idx").on(t.propertyId, t.startAt),
    index("tours_lead_idx").on(t.leadId),
  ],
);

export const leadCaptureReceipts = sqliteTable(
  "lead_capture_receipts",
  {
    callId: text("call_id")
      .notNull()
      .references(() => calls.id, { onDelete: "cascade" }),
    digest: text("digest").notNull(),
    leadId: text("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.callId, t.digest] })],
);

export const officeMessages = sqliteTable(
  "office_messages",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    propertyId: text("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    callId: text("call_id").references(() => calls.id, { onDelete: "set null" }),
    conversationId: text("conversation_id").references(() => calls.id, { onDelete: "set null" }),
    idempotencyKey: text("idempotency_key").notNull(),
    lineId: text("line_id").notNull(),
    lineRevision: integer("line_revision").notNull(),
    workflowId: text("workflow_id").notNull(),
    kind: text("kind").notNull(),
    callerStatedName: text("caller_stated_name"),
    callerStatedCallback: text("caller_stated_callback"),
    details: text("details", { mode: "json" }).$type<OfficeMessageDetail[]>().notNull(),
    body: text("body").notNull(),
    identityStatus: text("identity_status", { enum: officeMessageIdentityStatuses }).notNull(),
    residentId: text("resident_id").references(() => residents.id, { onDelete: "set null" }),
    unitId: text("unit_id").references(() => units.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("office_messages_org_intent_idx").on(t.orgId, t.idempotencyKey),
    index("office_messages_org_property_created_idx").on(t.orgId, t.propertyId, t.createdAt, t.id),
    oneOf("office_messages_identity_status_check", t.identityStatus, officeMessageIdentityStatuses),
    check(
      "office_messages_unverified_refs_check",
      sql`${t.identityStatus} = 'verified' or (${t.residentId} is null and ${t.unitId} is null)`,
    ),
    check(
      "office_messages_source_check",
      sql`not (${t.callId} is not null and ${t.conversationId} is not null)`,
    ),
    check("office_messages_revision_check", sql`${t.lineRevision} > 0`),
  ],
);

export const officeMessageIntents = sqliteTable(
  "office_message_intents",
  {
    callId: text("call_id")
      .primaryKey()
      .references(() => calls.id, { onDelete: "cascade" }),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    propertyId: text("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    intentKey: text("intent_key").notNull(),
    lineId: text("line_id").notNull(),
    lineRevision: integer("line_revision").notNull(),
    snapshotHash: text("snapshot_hash").notNull(),
    workflowId: text("workflow_id").notNull(),
    workflowEpoch: text("workflow_epoch").notNull(),
    identityEpoch: text("identity_epoch").notNull(),
    savedSpokenCount: integer("saved_spoken_count"),
    savedSpokenHash: text("saved_spoken_hash"),
  },
  (t) => [uniqueIndex("office_message_intents_org_key_idx").on(t.orgId, t.intentKey)],
);

export const workOrderNotes = sqliteTable(
  "work_order_notes",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    workOrderId: text("work_order_id")
      .notNull()
      .references(() => workOrders.id, { onDelete: "cascade" }),
    callId: text("call_id").references(() => calls.id, { onDelete: "set null" }),
    operatorCreated: integer("operator_created", { mode: "boolean" }).notNull().default(false),
    body: text("body").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("work_order_notes_work_order_idx").on(t.workOrderId),
    index("work_order_notes_org_order_created_idx").on(t.orgId, t.workOrderId, t.createdAt, t.id),
    index("work_order_notes_call_idx").on(t.callId),
  ],
);

export const events = sqliteTable(
  "events",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    type: text("type").$type<EventType>().notNull(),
    data: text("data", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    operationId: text("operation_id"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("events_org_seq_idx").on(t.orgId, t.seq)],
);

export const notificationKinds = [
  "new_lead",
  "office_message",
  "emergency",
  "repair_request",
  "tour_booked",
  "tour_moved",
  "tour_cancelled",
] as const;
export type NotificationKind = (typeof notificationKinds)[number];

export const notificationContacts = sqliteTable(
  "notification_contacts",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    propertyId: text("property_id").references(() => properties.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    email: text("email").notNull(),
    phone: text("phone"),
    kinds: text("kinds", { mode: "json" }).$type<NotificationKind[]>().notNull(),
    digest: integer("digest", { mode: "boolean" }).notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("notification_contacts_org_property_idx").on(t.orgId, t.propertyId)],
);

export const notificationConfirmationRequests = sqliteTable(
  "notification_confirmation_requests",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    contactId: text("contact_id")
      .notNull()
      .references(() => notificationContacts.id, { onDelete: "cascade" }),
    recipient: text("recipient").notNull(),
    propertyName: text("property_name").notNull(),
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp_ms" }).notNull().default(epochMs),
    createdAt: createdAt(),
  },
  (t) => [index("notification_confirmation_requests_due_idx").on(t.nextAttemptAt)],
);

export const notificationSettings = sqliteTable(
  "notification_settings",
  {
    propertyId: text("property_id")
      .primaryKey()
      .references(() => properties.id, { onDelete: "cascade" }),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    digestEnabled: integer("digest_enabled", { mode: "boolean" }).notNull().default(true),
    digestHour: integer("digest_hour").notNull().default(8),
    skipEmpty: integer("skip_empty", { mode: "boolean" }).notNull().default(true),
  },
  (t) => [check("notification_digest_hour_check", sql`${t.digestHour} between 0 and 23`)],
);

export const notificationCursors = sqliteTable("notification_cursors", {
  orgId: text("org_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  seq: integer("seq").notNull().default(0),
});

export const notificationEventProjections = sqliteTable("notification_event_projections", {
  eventId: text("event_id")
    .primaryKey()
    .references(() => events.id, { onDelete: "cascade" }),
});

export const notificationDigestRuns = sqliteTable(
  "notification_digest_runs",
  {
    propertyId: text("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    localDate: text("local_date").notNull(),
  },
  (t) => [primaryKey({ columns: [t.propertyId, t.localDate] })],
);

export const notificationDigestActivation = sqliteTable("notification_digest_activation", {
  propertyId: text("property_id")
    .primaryKey()
    .references(() => properties.id, { onDelete: "cascade" }),
  activatedAt: integer("activated_at", { mode: "timestamp_ms" }).notNull().default(epochMs),
});

export const notificationDeliveries = sqliteTable(
  "notification_deliveries",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    propertyId: text("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    sourceKey: text("source_key").notNull(),
    contactId: text("contact_id").notNull(),
    channel: text("channel").notNull().default("email"),
    transport: text("transport", { enum: ["smtp", "bridge"] }),
    propertyName: text("property_name"),
    recipient: text("recipient").notNull(),
    kind: text("kind").notNull(),
    subject: text("subject").notNull(),
    text: text("text").notNull(),
    html: text("html").notNull(),
    status: text("status", {
      enum: [
        "pending",
        "sending",
        "sent",
        "failed",
        "not_configured",
        "unknown",
        "waiting_confirmation",
      ],
    })
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp_ms" }).notNull().default(epochMs),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("notification_delivery_source_contact_channel_idx").on(
      t.orgId,
      t.sourceKey,
      t.contactId,
      t.channel,
    ),
    index("notification_delivery_due_idx").on(t.status, t.nextAttemptAt),
    index("notification_delivery_property_created_idx").on(t.orgId, t.propertyId, t.createdAt),
  ],
);

export const webhookEndpoints = sqliteTable(
  "webhook_endpoints",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    secret: text("secret").notNull(),
    events: text("events", { mode: "json" }).$type<WebhookEventType[]>().notNull(),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index("webhook_endpoints_org_created_idx").on(t.orgId, t.createdAt, t.id)],
);

export const webhookDeliveries = sqliteTable(
  "webhook_deliveries",
  {
    id: id(),
    endpointId: text("endpoint_id")
      .notNull()
      .references(() => webhookEndpoints.id, { onDelete: "cascade" }),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    eventType: text("event_type").$type<WebhookEventType>().notNull(),
    eventId: text("event_id").references(() => events.id, { onDelete: "set null" }),
    payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    status: text("status", { enum: webhookDeliveryStatuses }).notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp_ms" }).notNull().default(epochMs),
    lastError: text("last_error"),
    lastStatusCode: integer("last_status_code"),
    deliveredAt: integer("delivered_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("webhook_deliveries_due_idx").on(t.status, t.nextAttemptAt),
    index("webhook_deliveries_org_created_idx").on(t.orgId, t.createdAt, t.id),
    oneOf("webhook_deliveries_status_check", t.status, webhookDeliveryStatuses),
  ],
);

export const pmsConnections = sqliteTable(
  "pms_connections",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    accountRef: text("account_ref").notNull(),
    status: text("status", { enum: pmsConnectionStatuses }).notNull().default("active"),
    syncState: text("sync_state", { mode: "json" })
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    syncNextAt: integer("sync_next_at", { mode: "timestamp_ms" }).notNull().default(epochMs),
    syncLeaseUntil: integer("sync_lease_until", { mode: "timestamp_ms" }),
    syncLeaseToken: text("sync_lease_token"),
    identityGeneration: integer("identity_generation").notNull().default(0),
    syncPass: integer("sync_pass").notNull().default(0),
    syncFullRequested: integer("sync_full_requested", { mode: "boolean" }).notNull().default(true),
    syncAttempts: integer("sync_attempts").notNull().default(0),
    lastSyncedAt: integer("last_synced_at", { mode: "timestamp_ms" }),
    lastFullSyncAt: integer("last_full_sync_at", { mode: "timestamp_ms" }),
    lastError: text("last_error"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("pms_connections_org_live_idx")
      .on(t.orgId)
      .where(sql`${t.status} <> 'disconnected'`),
    index("pms_connections_due_idx").on(t.status, t.syncNextAt),
    index("pms_connections_org_created_idx").on(t.orgId, t.createdAt, t.id),
    oneOf("pms_connections_status_check", t.status, pmsConnectionStatuses),
  ],
);

export const pmsCredentials = sqliteTable(
  "pms_credentials",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    connectionId: text("connection_id")
      .notNull()
      .references(() => pmsConnections.id, { onDelete: "cascade" }),
    keyId: text("key_id").notNull(),
    sealed: text("sealed").notNull(),
    hint: text("hint").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("pms_credentials_connection_idx").on(t.connectionId)],
);

export const externalIds = sqliteTable(
  "external_ids",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    connectionId: text("connection_id")
      .notNull()
      .references(() => pmsConnections.id, { onDelete: "cascade" }),
    entity: text("entity", { enum: pmsEntities }).notNull(),
    localId: text("local_id").notNull(),
    externalId: text("external_id").notNull(),
    contentHash: text("content_hash").notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }).notNull().default(epochMs),
    seenPass: integer("seen_pass").notNull().default(0),
    goneAt: integer("gone_at", { mode: "timestamp_ms" }),
    outcomeCheckedAt: integer("outcome_checked_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("external_ids_remote_idx").on(t.connectionId, t.entity, t.externalId),
    uniqueIndex("external_ids_local_idx").on(t.connectionId, t.entity, t.localId),
    index("external_ids_local_lookup_idx").on(t.entity, t.localId),
    oneOf("external_ids_entity_check", t.entity, pmsEntities),
  ],
);

export const pmsSyncIssues = sqliteTable(
  "pms_sync_issues",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    connectionId: text("connection_id")
      .notNull()
      .references(() => pmsConnections.id, { onDelete: "cascade" }),
    entity: text("entity", { enum: pmsEntities }).notNull(),
    externalId: text("external_id").notNull(),
    kind: text("kind").$type<"ambiguous_match" | "gone" | "unmapped_parent">().notNull(),
    detail: text("detail").notNull(),
    resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("pms_sync_issues_open_idx")
      .on(t.connectionId, t.entity, t.externalId, t.kind)
      .where(sql`${t.resolvedAt} IS NULL`),
    oneOf("pms_sync_issues_entity_check", t.entity, pmsEntities),
  ],
);

export const callLeases = sqliteTable("call_leases", {
  callId: text("call_id")
    .primaryKey()
    .references(() => calls.id, { onDelete: "cascade" }),
  owner: text("owner").notNull(),
  generation: integer("generation").notNull().default(0),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  acquiredAt: integer("acquired_at", { mode: "timestamp_ms" }).notNull().default(epochMs),
});

export const organizationsRelations = relations(organizations, ({ many }) => ({
  properties: many(properties),
  apiKeys: many(apiKeys),
}));

export const propertiesRelations = relations(properties, ({ one, many }) => ({
  organization: one(organizations, { fields: [properties.orgId], references: [organizations.id] }),
  units: many(units),
  documents: many(documents),
}));

export const unitsRelations = relations(units, ({ one, many }) => ({
  property: one(properties, { fields: [units.propertyId], references: [properties.id] }),
  residents: many(residents),
}));

export const residentsRelations = relations(residents, ({ one }) => ({
  unit: one(units, { fields: [residents.unitId], references: [units.id] }),
}));

export const documentsRelations = relations(documents, ({ one, many }) => ({
  property: one(properties, { fields: [documents.propertyId], references: [properties.id] }),
  chunks: many(documentChunks),
}));

export const documentChunksRelations = relations(documentChunks, ({ one }) => ({
  document: one(documents, { fields: [documentChunks.documentId], references: [documents.id] }),
}));

export const smsNumbersRelations = relations(smsNumbers, ({ one, many }) => ({
  org: one(organizations, { fields: [smsNumbers.orgId], references: [organizations.id] }),
  property: one(properties, { fields: [smsNumbers.propertyId], references: [properties.id] }),
  calls: many(calls),
}));

export const smsSuppressionsRelations = relations(smsSuppressions, ({ one }) => ({
  org: one(organizations, { fields: [smsSuppressions.orgId], references: [organizations.id] }),
}));

export const smsOptOutsRelations = relations(smsOptOuts, ({ one }) => ({
  number: one(smsNumbers, { fields: [smsOptOuts.smsNumberId], references: [smsNumbers.id] }),
}));

export const callsRelations = relations(calls, ({ one, many }) => ({
  property: one(properties, { fields: [calls.propertyId], references: [properties.id] }),
  resident: one(residents, { fields: [calls.residentId], references: [residents.id] }),
  unit: one(units, { fields: [calls.unitId], references: [units.id] }),
  turns: many(callTurns),
  triages: many(triages),
  workOrders: many(workOrders),
  messages: many(channelMessages),
  smsNumber: one(smsNumbers, { fields: [calls.smsNumberId], references: [smsNumbers.id] }),
}));

export const callTurnsRelations = relations(callTurns, ({ one }) => ({
  call: one(calls, { fields: [callTurns.callId], references: [calls.id] }),
}));

export const triagesRelations = relations(triages, ({ one }) => ({
  call: one(calls, { fields: [triages.callId], references: [calls.id] }),
}));

export const workOrdersRelations = relations(workOrders, ({ one }) => ({
  call: one(calls, { fields: [workOrders.callId], references: [calls.id] }),
  triage: one(triages, { fields: [workOrders.triageId], references: [triages.id] }),
  property: one(properties, { fields: [workOrders.propertyId], references: [properties.id] }),
}));

export const widgetKeysRelations = relations(widgetKeys, ({ one, many }) => ({
  property: one(properties, { fields: [widgetKeys.propertyId], references: [properties.id] }),
  sessions: many(widgetSessions),
}));

export const widgetSessionsRelations = relations(widgetSessions, ({ one }) => ({
  call: one(calls, { fields: [widgetSessions.callId], references: [calls.id] }),
  key: one(widgetKeys, { fields: [widgetSessions.keyId], references: [widgetKeys.id] }),
}));

export const channelMessagesRelations = relations(channelMessages, ({ one }) => ({
  call: one(calls, { fields: [channelMessages.callId], references: [calls.id] }),
}));

export const webhookEndpointsRelations = relations(webhookEndpoints, ({ many }) => ({
  deliveries: many(webhookDeliveries),
}));

export const webhookDeliveriesRelations = relations(webhookDeliveries, ({ one }) => ({
  endpoint: one(webhookEndpoints, {
    fields: [webhookDeliveries.endpointId],
    references: [webhookEndpoints.id],
  }),
}));

export type Organization = typeof organizations.$inferSelect;
export type ApiKey = typeof apiKeys.$inferSelect;
export type AuditEntry = typeof auditLog.$inferSelect;
export type IdempotencyKey = typeof idempotencyKeys.$inferSelect;
export type Property = typeof properties.$inferSelect;
export type Unit = typeof units.$inferSelect;
export type Resident = typeof residents.$inferSelect;
export type Document = typeof documents.$inferSelect;
export type DocumentChunk = typeof documentChunks.$inferSelect;
export type Call = typeof calls.$inferSelect;
export type CallTurn = typeof callTurns.$inferSelect;
export type Triage = typeof triages.$inferSelect;
export type WorkOrder = typeof workOrders.$inferSelect;
export type WorkOrderNote = typeof workOrderNotes.$inferSelect;
export type WebhookEndpoint = typeof webhookEndpoints.$inferSelect;
export type ResidentPhone = typeof residentPhones.$inferSelect;
export type PmsConnection = typeof pmsConnections.$inferSelect;
export type PmsCredential = typeof pmsCredentials.$inferSelect;
export type ExternalId = typeof externalIds.$inferSelect;
export type Event = typeof events.$inferSelect;
export type WebhookDelivery = typeof webhookDeliveries.$inferSelect;
export type CallLease = typeof callLeases.$inferSelect;
