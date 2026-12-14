/**
 * Zod schemas for the public API. Request schemas validate untrusted input; response schemas
 * document the wire shape (Dates as ISO strings) and type-check the `toJson` helpers in routes.
 * `z` comes from `@hono/zod-openapi` so `.openapi()` is attached before module evaluation.
 */
import { z } from "@hono/zod-openapi";
import type { ZodType } from "zod";
import { FIRE_SAFETY_NOTICE } from "../agent/speech.js";
import { events as callReviewEvents } from "../calls/call-review-lifecycle.js";
import {
  callChannels,
  callDirections,
  callerRecognitionModes,
  callProviders,
  callReviewStates,
  callStatuses,
  documentKinds,
  EVENT_TYPES,
  issueCategories,
  modelRequestOutcomes,
  modelRequestPurposes,
  modelUsageStatuses,
  pmsConnectionStatuses,
  responsibilities,
  triageStatuses,
  turnRoles,
  urgencies,
  WEBHOOK_EVENT_TYPES,
  type WebhookEventType as WebhookEventName,
  webhookDeliveryStatuses,
  workflowSelectors,
  workOrderStatuses,
} from "../db/schema.js";
import { EVENT_PAGE_DEFAULT, EVENT_PAGE_MAX } from "../events/store.js";
import { ApiError } from "./errors.js";

export const E164 = /^\+[1-9]\d{6,14}$/;
export const Phone = z.string().regex(E164, "must be an E.164 phone number such as +15551234567");
const Timestamp = z.iso.datetime();
const JsonObject = z.record(z.string(), z.unknown());

const nonEmpty = <S extends z.ZodObject>(schema: S): S =>
  schema.refine((body) => Object.keys(body).length > 0, {
    message: "at least one field is required",
  });

export const PropertyIdList = z
  .union([z.string(), z.array(z.string())])
  .transform((value) =>
    typeof value === "string"
      ? value
          .split(",")
          .map((id) => id.trim())
          .filter((id) => id.length > 0)
      : value,
  )
  .pipe(z.array(z.uuid()).min(1, "name at least one property"))
  .transform((ids) => [...new Set(ids)]);

export const IdParam = z.object({
  id: z.uuid().openapi({ param: { name: "id", in: "path" } }),
});

export const ErrorBody = z
  .object({
    error: z.object({
      code: z.string(),
      message: z.string(),
      details: z.unknown().optional(),
      requestId: z.string().optional(),
      fields: z.unknown().optional(),
    }),
  })
  .openapi("Error");

const FireSafetyNoticeText = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\p{Cc}<>{}[\]\\]+$/u, "must be plain text on one line")
  .refine(
    (text) => /[.!?]$/.test(text) && (text.match(/[.!?]+/g)?.length ?? 0) <= 2,
    "must be one or two sentences, ending with . ! or ?",
  );

export const PropertySchema = z
  .object({
    id: z.uuid(),
    orgId: z.uuid(),
    name: z.string(),
    address: z.string(),
    phoneNumber: Phone.nullable().openapi({
      description:
        "The Twilio number that rings this property. Bound by the operator with the CLI; read-only through the API.",
    }),
    timezone: z.string(),
    emergencyContactPhone: Phone.nullable(),
    fireSafetyNoticeEnabled: z.boolean().openapi({
      description:
        "Whether a voice caller who describes fire risk hears the fire safety sentence right after the property emergency sentence. On by default.",
    }),
    fireSafetyNoticeText: z
      .string()
      .nullable()
      .openapi({
        description: `The fire safety sentence for this property, or null for the default: "${FIRE_SAFETY_NOTICE}"`,
      }),
    notes: z.string().nullable(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .openapi("Property");

export const CreateProperty = z
  .object({
    name: z.string().min(1),
    address: z.string().min(1),
    timezone: z.string().min(1).optional(),
    emergencyContactPhone: Phone.nullable().optional(),
    fireSafetyNoticeEnabled: z.boolean().optional(),
    fireSafetyNoticeText: FireSafetyNoticeText.nullable().optional(),
    notes: z.string().nullable().optional(),
  })
  .openapi("CreateProperty");

export const UpdateProperty = nonEmpty(CreateProperty.partial()).openapi("UpdateProperty");

export const UnitSchema = z
  .object({
    id: z.uuid(),
    propertyId: z.uuid(),
    label: z.string(),
    createdAt: Timestamp,
  })
  .openapi("Unit");

export const CreateUnit = z.object({ label: z.string().min(1) }).openapi("CreateUnit");

export const ResidentSchema = z
  .object({
    id: z.uuid(),
    orgId: z.uuid(),
    unitId: z.uuid().nullable(),
    name: z.string(),
    phone: Phone.nullable(),
    email: z.string().nullable(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .openapi("Resident");

export const CreateResident = z
  .object({
    name: z.string().min(1),
    phone: Phone.nullable().optional(),
    email: z.email().nullable().optional(),
    unitId: z.uuid().nullable().optional(),
  })
  .openapi("CreateResident");

export const UpdateResident = nonEmpty(CreateResident.partial()).openapi("UpdateResident");

export const ResidentListQuery = z.object({
  unitId: z.uuid().optional(),
  propertyId: z.uuid().optional(),
});

export const DocumentKind = z.enum(documentKinds);

export const DocumentSchema = z
  .object({
    id: z.uuid(),
    orgId: z.uuid(),
    propertyId: z.uuid().nullable(),
    title: z.string(),
    kind: DocumentKind,
    isPublic: z.boolean(),
    content: z.string(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .openapi("Document");

export const DocumentSummarySchema = DocumentSchema.omit({ content: true }).openapi(
  "DocumentSummary",
);

export const DocumentInputSchema = z
  .object({
    propertyId: z.uuid().nullable().default(null),
    title: z.string().min(1).max(500),
    kind: DocumentKind.default("other"),
    content: z.string().min(1).max(500_000),
  })
  .openapi("DocumentInput");

export const DocumentListQuery = z.object({ propertyId: z.uuid().optional() });

export const DocumentSearchRequest = z
  .object({
    query: z.string().min(1),
    propertyId: z.uuid().optional(),
  })
  .openapi("DocumentSearchRequest");

export const SearchHitSchema = z
  .object({
    chunkId: z.uuid(),
    documentId: z.uuid(),
    documentTitle: z.string(),
    documentKind: DocumentKind,
    propertyId: z.uuid().nullable(),
    content: z.string(),
    rank: z.number(),
  })
  .openapi("SearchHit");

export const DocumentSearchResponse = z
  .object({ hits: z.array(SearchHitSchema) })
  .openapi("DocumentSearchResponse");

export const CallStatus = z.enum(callStatuses);
export const TriageStatus = z.enum(triageStatuses);
export const CallReviewState = z.enum(callReviewStates);

export const CallSchema = z
  .object({
    id: z.uuid(),
    orgId: z.uuid(),
    propertyId: z.uuid(),
    unitId: z.uuid().nullable(),
    residentId: z.uuid().nullable(),
    twilioCallSid: z.string().nullable(),
    provider: z.enum(callProviders),
    providerCallId: z.string(),
    channel: z.enum(callChannels),
    fromNumber: z.string().nullable(),
    toNumber: z.string().nullable(),
    direction: z.enum(callDirections),
    status: CallStatus,
    triageStatus: TriageStatus,
    reviewState: CallReviewState,
    reviewAllowedEvents: z.array(z.enum(callReviewEvents)).optional(),
    reviewRefusalReason: z.object({ code: z.string(), message: z.string() }).nullable().optional(),
    triageAttempts: z.number().int(),
    triageNextAttemptAt: Timestamp.nullable(),
    triageError: z.string().nullable(),
    startedAt: Timestamp,
    endedAt: Timestamp.nullable(),
    durationSeconds: z.number().int().nullable(),
    recordingSid: z.string().nullable(),
    recordingUrl: z.string().nullable(),
    handoffReason: z.string().nullable(),
    handoffData: JsonObject.nullable(),
    summary: z.string().nullable(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .openapi("Call");

export const CallTurnSchema = z
  .object({
    id: z.uuid(),
    callId: z.uuid(),
    seq: z.number().int(),
    role: z.enum(turnRoles),
    content: z.string(),
    lang: z.string().nullable(),
    interrupted: z.boolean(),
    toolName: z.string().nullable(),
    toolInput: JsonObject.nullable(),
    toolOutput: z.unknown(),
    durationMs: z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .describe(
        "How long the tool ran, in milliseconds. Null for other turns and for older calls.",
      ),
    createdAt: Timestamp,
  })
  .openapi("CallTurn");

export const CallListQuery = z.object({
  propertyId: z.uuid().optional(),
  status: CallStatus.optional(),
  triageStatus: TriageStatus.optional(),
  reviewState: CallReviewState.optional(),
  channel: z.enum([...callChannels, "all"]).default("voice"),
});

export const UpdateCallReview = z.object({ reviewState: CallReviewState });

export const CallListItemSchema = CallSchema.extend({
  severity: z.enum(urgencies).nullable(),
}).openapi("CallListItem");

export const IssueCategory = z.enum(issueCategories);
export const Urgency = z.enum(urgencies);

export const TriageCitationSchema = z
  .object({
    documentId: z.uuid(),
    chunkId: z.uuid(),
    quote: z.string(),
  })
  .openapi("TriageCitation");

export const TriageSchema = z
  .object({
    id: z.uuid(),
    orgId: z.uuid(),
    callId: z.uuid().nullable(),
    propertyId: z.uuid().nullable(),
    category: IssueCategory,
    urgency: Urgency,
    responsibility: z.enum(responsibilities).openapi({
      description:
        "Who pays for the repair according to the property's documents. It is tenant when the landlord repairs but bills the tenant, so a visit can still be needed; see requiresVendor.",
    }),
    summary: z.string(),
    recommendedAction: z.string(),
    requiresVendor: z.boolean(),
    vendorTrade: z.string().nullable(),
    citations: z.array(TriageCitationSchema),
    confidence: z.number().min(0).max(1),
    model: z.string(),
    createdAt: Timestamp,
  })
  .openapi("Triage");

export const TriageRequest = z
  .object({
    text: z.string().min(1),
    propertyId: z.uuid().optional(),
    context: z
      .object({
        propertyName: z.string().optional(),
        propertyNotes: z.string().nullable().optional(),
        residentName: z.string().nullable().optional(),
        unitLabel: z.string().nullable().optional(),
      })
      .optional(),
  })
  .openapi("TriageRequest");

export const TriageResponse = z.object({ triage: TriageSchema }).openapi("TriageResponse");

export const WorkOrderStatus = z.enum(workOrderStatuses);

export const WorkOrderSchema = z
  .object({
    id: z.uuid(),
    orgId: z.uuid(),
    propertyId: z.uuid(),
    unitId: z.uuid().nullable(),
    residentId: z.uuid().nullable(),
    callId: z.uuid().nullable(),
    triageId: z.uuid().nullable(),
    status: WorkOrderStatus,
    priority: Urgency,
    category: IssueCategory,
    title: z.string(),
    description: z.string(),
    externalRef: z.string().nullable(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .openapi("WorkOrder");

export const WorkOrderApiSchema = WorkOrderSchema.extend({
  allowedEvents: z
    .array(z.enum(["set_open", "set_assigned", "set_in_progress", "set_resolved", "set_canceled"]))
    .optional(),
  refusalReason: z.object({ code: z.string(), message: z.string() }).nullable().optional(),
}).openapi("WorkOrderApi");

export const CreateWorkOrder = z
  .object({
    propertyId: z.uuid(),
    unitId: z.uuid().nullable().optional(),
    residentId: z.uuid().nullable().optional(),
    title: z.string().min(1),
    description: z.string().default(""),
    priority: Urgency.default("routine"),
    category: IssueCategory.default("other"),
  })
  .openapi("CreateWorkOrder");

export const UpdateWorkOrder = nonEmpty(
  z.object({
    status: WorkOrderStatus.optional(),
    externalRef: z.string().nullable().optional(),
    title: z.string().min(1).optional(),
    description: z.string().optional(),
  }),
).openapi("UpdateWorkOrder");

export const WorkOrderListQuery = z.object({
  propertyId: z.uuid().optional(),
  status: WorkOrderStatus.optional(),
  priority: Urgency.optional(),
  sort: z.enum(["newest", "emergency-first"]).default("newest"),
});

export const CallWorkflowSwitchSchema = z
  .object({
    seq: z.number().int().nonnegative(),
    fromWorkflowId: z.string().nullable(),
    toWorkflowId: z.string(),
    turnIndex: z.number().int().nonnegative(),
    selectedBy: z
      .enum(workflowSelectors)
      .nullable()
      .describe(
        "Who chose the workflow: the answering model, the opening router model, or the routing emergency check. Null on switches recorded before this field existed.",
      ),
    createdAt: Timestamp,
  })
  .openapi("CallWorkflowSwitch");

export const CallModelRequestSchema = z
  .object({
    responseId: z
      .number()
      .int()
      .nullable()
      .describe("The voice provider's response the request served. Null outside a voice response."),
    iteration: z.number().int().nullable().describe("The model step within that response."),
    purpose: z.enum(modelRequestPurposes),
    raceId: z
      .string()
      .nullable()
      .describe(
        "Shared by requests that competed for one answer. Null when the request ran alone.",
      ),
    used: z
      .boolean()
      .describe("Whether this request's output was used. False for the losers of a race."),
    model: z.string().describe("The model the provider reported serving."),
    workflowId: z.string().nullable(),
    startedAt: Timestamp,
    startMs: z
      .number()
      .int()
      .describe("When the request started, in milliseconds after the caller's turn arrived."),
    firstEventMs: z.number().int().nullable(),
    firstTextMs: z
      .number()
      .int()
      .nullable()
      .describe("When the first speakable text reached the transport. Null when none did."),
    endMs: z.number().int(),
    outcome: z.enum(modelRequestOutcomes),
    stopReason: z.string().nullable(),
    retries: z.number().int().nonnegative().nullable(),
    spokenChars: z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .describe("Characters handed to speech before an aborted answer stopped."),
    inputTokens: z.number().int().nullable(),
    outputTokens: z.number().int().nullable(),
    cacheReadTokens: z.number().int().nullable(),
    cacheWriteTokens: z.number().int().nullable(),
    usageStatus: z.enum(modelUsageStatuses),
    providerRequestId: z.string().nullable(),
  })
  .openapi("CallModelRequest");

export const CallDetailSchema = z
  .object({
    call: CallSchema,
    turns: z.array(CallTurnSchema),
    triages: z.array(TriageSchema),
    workOrders: z.array(WorkOrderApiSchema),
    workflowSwitches: z.array(CallWorkflowSwitchSchema),
    modelRequests: z
      .array(CallModelRequestSchema)
      .describe(
        "Each model request made for the call in start order, with timings and usage. Kept for 30 days after the call ends.",
      ),
  })
  .openapi("CallDetail");

export const WebhookEventType = z.enum(WEBHOOK_EVENT_TYPES);

export const WebhookEndpointSchema = z
  .object({
    id: z.uuid(),
    orgId: z.uuid(),
    url: z.string(),
    events: z.array(WebhookEventType),
    active: z.boolean(),
    createdAt: Timestamp,
  })
  .openapi("WebhookEndpoint");

export const WebhookEndpointCreatedSchema = WebhookEndpointSchema.extend({
  secret: z.string(),
}).openapi("WebhookEndpointCreated");

export const CreateWebhookEndpoint = z
  .object({
    url: z.url(),
    events: z.array(WebhookEventType).min(1),
  })
  .openapi("CreateWebhookEndpoint");

export const UpdateWebhookEndpoint = nonEmpty(
  CreateWebhookEndpoint.extend({ active: z.boolean() }).partial(),
).openapi("UpdateWebhookEndpoint");

export const WebhookDeliverySchema = z
  .object({
    id: z.uuid(),
    endpointId: z.uuid(),
    orgId: z.uuid(),
    eventType: WebhookEventType,
    payload: JsonObject,
    status: z.enum(webhookDeliveryStatuses),
    attempts: z.number().int(),
    nextAttemptAt: Timestamp,
    lastError: z.string().nullable(),
    lastStatusCode: z.number().int().nullable(),
    deliveredAt: Timestamp.nullable(),
    createdAt: Timestamp,
  })
  .openapi("WebhookDelivery");

export const WebhookDeliveryListQuery = z.object({
  endpointId: z.uuid().optional(),
  status: z.enum(webhookDeliveryStatuses).optional(),
});

export const CallCompletedData = z
  .object({
    call: z.object({
      id: z.uuid(),
      twilioCallSid: z.string().nullable(),
      provider: z.enum(callProviders),
      providerCallId: z.string(),
      channel: z.enum(callChannels),
      propertyId: z.uuid(),
      residentId: z.uuid().nullable(),
      unitId: z.uuid().nullable(),
      fromNumber: z.string().nullable(),
      toNumber: z.string().nullable(),
      status: CallStatus,
      startedAt: Timestamp,
      endedAt: Timestamp.nullable(),
      durationSeconds: z.number().int().nullable(),
      handoffReason: z.string().nullable(),
    }),
  })
  .openapi("CallCompletedData");

export const CallTriagedData = z
  .object({
    call: z.object({
      id: z.uuid(),
      twilioCallSid: z.string().nullable(),
      provider: z.enum(callProviders),
      providerCallId: z.string(),
      channel: z.enum(callChannels),
      propertyId: z.uuid(),
      residentId: z.uuid().nullable(),
      unitId: z.uuid().nullable(),
    }),
    triage: TriageSchema.omit({ orgId: true }),
    workOrder: WorkOrderSchema.nullable(),
  })
  .openapi("CallTriagedData");

const ConversationSummary = z.object({
  id: z.uuid(),
  twilioCallSid: z.string().nullable(),
  provider: z.enum(callProviders),
  providerCallId: z.string(),
  channel: z.literal("sms").or(z.literal("web_chat")),
  propertyId: z.uuid(),
  residentId: z.uuid().nullable(),
  unitId: z.uuid().nullable(),
});

export const ConversationCompletedData = z
  .object({
    conversation: ConversationSummary.extend({
      fromNumber: z.string().nullable(),
      toNumber: z.string().nullable(),
      status: CallStatus,
      startedAt: Timestamp,
      endedAt: Timestamp.nullable(),
      durationSeconds: z.number().int().nullable(),
      handoffReason: z.string().nullable(),
    }),
  })
  .openapi("ConversationCompletedData");

export const ConversationTriagedData = z
  .object({
    conversation: ConversationSummary,
    triage: TriageSchema.omit({ orgId: true }),
    workOrder: WorkOrderSchema.nullable(),
  })
  .openapi("ConversationTriagedData");

export const WorkOrderCreatedData = z
  .object({ workOrder: WorkOrderSchema })
  .openapi("WorkOrderCreatedData");

export const WorkOrderNoteAddedData = z
  .object({
    workOrder: WorkOrderSchema,
    note: z.object({
      id: z.uuid(),
      workOrderId: z.uuid(),
      callId: z.uuid().nullable(),
      body: z.string(),
      createdAt: Timestamp,
    }),
  })
  .openapi("WorkOrderNoteAddedData");

export const WorkOrderUnitLinkedData = z
  .object({ workOrder: WorkOrderSchema })
  .openapi("WorkOrderUnitLinkedData");

export const WorkOrderUpdatedData = z
  .object({
    workOrder: WorkOrderSchema,
    changed: z.array(z.string()).min(1),
  })
  .openapi("WorkOrderUpdatedData");

export const OfficeMessageCreatedData = z
  .object({
    messageId: z.uuid(),
    propertyId: z.uuid(),
    callId: z.uuid().nullable(),
    conversationId: z.uuid().nullable(),
    kind: z.string(),
    identityStatus: z.enum(["verified", "unverified"]),
    createdAt: Timestamp,
  })
  .openapi("OfficeMessageCreatedData");

export const LeadEventData = z
  .object({
    leadId: z.uuid(),
    propertyId: z.uuid(),
    status: z.enum(["new", "contacted", "tour_booked", "applied", "leased", "lost"]),
    lastActivityAt: Timestamp,
  })
  .openapi("LeadEventData");

export const TourEventData = z
  .object({
    tourId: z.uuid(),
    propertyId: z.uuid(),
    leadId: z.uuid(),
    status: z.enum(["booked", "completed", "cancelled", "no_show"]),
    startAt: Timestamp,
  })
  .openapi("TourEventData");

const envelope = <T extends WebhookEventName, D extends ZodType>(type: T, data: D) =>
  z.object({ id: z.uuid(), type: z.literal(type), createdAt: Timestamp, data });

export const WebhookEnvelope = z.discriminatedUnion("type", [
  envelope("call.completed", CallCompletedData),
  envelope("call.triaged", CallTriagedData),
  envelope("conversation.completed", ConversationCompletedData),
  envelope("conversation.triaged", ConversationTriagedData),
  envelope("work_order.created", WorkOrderCreatedData),
  envelope("work_order.updated", WorkOrderUpdatedData),
  envelope("work_order.note_added", WorkOrderNoteAddedData),
  envelope("work_order.unit_linked", WorkOrderUnitLinkedData),
  envelope("office_message.created", OfficeMessageCreatedData),
  envelope("lead.created", LeadEventData),
  envelope("lead.updated", LeadEventData),
  envelope("tour.booked", TourEventData),
  envelope("tour.rescheduled", TourEventData),
  envelope("tour.cancelled", TourEventData),
  envelope("tour.completed", TourEventData),
  envelope("tour.updated", TourEventData),
]);

export const EventType = z.enum(EVENT_TYPES);

export const EventSchema = z
  .object({
    id: z.uuid(),
    seq: z.number().int().min(1),
    type: EventType,
    createdAt: Timestamp,
    data: JsonObject,
  })
  .openapi("Event");

export const EventList = listOf(EventSchema, "EventList");

export const EventListQuery = z.object({
  after: z.coerce
    .number()
    .int()
    .min(0)
    .optional()
    .openapi({ description: "Return events whose `seq` is greater than this" }),
  limit: z.coerce.number().int().min(1).max(EVENT_PAGE_MAX).default(EVENT_PAGE_DEFAULT),
});

export const OrganizationSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    callerRecognition: z.enum(callerRecognitionModes).openapi({
      description:
        "`greet_first_name` lets a caller-ID match greet the caller by first name, as a question (“Hi, is this Robert?”). Nothing else is disclosed until the caller states their unit. Off by default.",
    }),
    recordingDisclosureEnabled: z.boolean(),
    recordingDisclosureText: z.string().nullable(),
    createdAt: Timestamp,
  })
  .openapi("Organization");

const organizationUpdateAlternatives = [
  { required: ["callerRecognition"] },
  { required: ["recordingDisclosureEnabled"] },
  { required: ["recordingDisclosureText"] },
];

export const UpdateOrganization = z
  .object({
    callerRecognition: z.enum(callerRecognitionModes).optional(),
    recordingDisclosureEnabled: z.boolean().optional(),
    recordingDisclosureText: z.string().trim().min(1).regex(/\S/).nullable().optional(),
  })
  .refine((input) => Object.values(input).some((value) => value !== undefined), {
    message: "At least one organization setting is required",
  })
  .openapi("UpdateOrganization", { anyOf: organizationUpdateAlternatives })
  .meta({ anyOf: organizationUpdateAlternatives });

const PmsCredentials = z.record(z.string(), z.unknown()).openapi({
  description:
    "The vendor credential is write-only, sealed at rest and never returned. Rentvine uses `{ accessKey, secret }`. Experimental Buildium uses `{ clientId, clientSecret, experimental: true }` with sandbox or production as accountRef. Experimental AppFolio uses `{ clientId, clientSecret, experimental: true, grant: 'plus' | 'max' }` with developer ID as accountRef. Both experimental connectors lack account validation and require validation before production identity decisions. All connectors are read-only.",
});

export const PmsConnectionSchema = z
  .object({
    id: z.uuid(),
    kind: z.string().openapi({ example: "rentvine" }),
    accountRef: z
      .string()
      .openapi({ description: "The vendor account, such as a Rentvine subdomain" }),
    status: z.enum(pmsConnectionStatuses),
    credentialHint: z.string().nullable().openapi({
      description: "Last characters of the access key, to tell credentials apart",
    }),
    syncNextAt: Timestamp,
    syncFullRequested: z.boolean(),
    lastSyncedAt: Timestamp.nullable(),
    lastFullSyncAt: Timestamp.nullable(),
    lastError: z.string().nullable(),
    createdAt: Timestamp,
  })
  .openapi("PmsConnection");

export const PmsConnectionList = z
  .object({ items: z.array(PmsConnectionSchema) })
  .openapi("PmsConnectionList");

export const CurrentPmsConnection = z
  .object({
    connection: z
      .object({
        id: z.uuid(),
        kind: z.string(),
        status: z.enum(["active", "auth_failed", "paused"]),
        lastSyncedAt: Timestamp.nullable(),
        error: z.enum(["authentication", "paused", "sync_failed"]).nullable(),
      })
      .nullable(),
  })
  .openapi("CurrentPmsConnection");

export const CreatePmsConnection = z
  .object({
    kind: z.string().min(1).openapi({ example: "rentvine" }),
    accountRef: z.string().min(1),
    credentials: PmsCredentials,
  })
  .openapi("CreatePmsConnection");

export const RotatePmsCredentials = z
  .object({ credentials: PmsCredentials })
  .openapi("RotatePmsCredentials");

export const SyncPmsConnection = z
  .object({
    full: z.boolean().default(false).openapi({
      description: "Read everything and mark what the vendor no longer has as gone",
    }),
  })
  .openapi("SyncPmsConnection");

export const security = [{ ApiKey: [] }];

export function listOf<S extends ZodType>(item: S, name: string) {
  return z.object({ items: z.array(item), nextCursor: z.string().nullable() }).openapi(name);
}

export function jsonContent<S extends ZodType>(schema: S, description: string) {
  return { description, content: { "application/json": { schema } } };
}

export function jsonBody<S extends ZodType>(schema: S) {
  return { required: true as const, content: { "application/json": { schema } } };
}

const ERROR_RESPONSES = {
  400: jsonContent(ErrorBody, "Malformed request (for example an invalid cursor)"),
  401: jsonContent(ErrorBody, "Missing or invalid API key"),
  403: jsonContent(ErrorBody, "Insufficient scope"),
  404: jsonContent(ErrorBody, "Not found in this organization"),
  409: jsonContent(ErrorBody, "Conflict with an existing resource"),
  422: jsonContent(ErrorBody, "Validation failed; `details` lists the issues"),
  429: jsonContent(ErrorBody, "Rate limit exceeded"),
  501: jsonContent(ErrorBody, "Not supported by this instance"),
  503: jsonContent(ErrorBody, "A dependency is unavailable"),
} as const;

type ErrorCode = keyof typeof ERROR_RESPONSES;

export function errors<K extends ErrorCode>(...codes: K[]): Pick<typeof ERROR_RESPONSES, K> {
  const picked: Partial<Record<ErrorCode, (typeof ERROR_RESPONSES)[ErrorCode]>> = {};
  for (const code of codes) picked[code] = ERROR_RESPONSES[code];
  return picked as Pick<typeof ERROR_RESPONSES, K>;
}

export function invalidReference(field: string, message: string): ApiError {
  return new ApiError(422, "validation_error", message, [{ path: [field], message }]);
}
