import { RISKS } from "../operations/types.js";

export const CHANNELS = ["voice", "sms", "web_chat"] as const;
export const PROVIDERS = ["twilio", "retell", "telnyx", "web"] as const;
export const DIRECTIONS = ["inbound", "outbound"] as const;
export const CLOSED_STATUSES = ["completed", "failed", "busy", "no_answer", "canceled"] as const;
export const HANDOFF_REASONS = [
  "emergency",
  "callback",
  "resolved",
  "agent_error",
  "routing_transfer",
] as const;
export const PRIORITIES = ["emergency", "urgent", "routine", "informational"] as const;
export const CATEGORIES = [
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
export const RESPONSIBILITIES = ["landlord", "tenant", "unclear"] as const;
export const TOOL_NAMES = [
  "search_documents",
  "search_listings",
  "get_property_facts",
  "lookup_resident",
  "reject_caller_recognition",
  "get_open_work_orders",
  "add_work_order_note",
  "create_work_order",
  "escalate_emergency",
  "end_call",
  "save_custom_message",
  "save_leasing_inquiry",
  "tour_slots",
  "tour_book",
  "tour_find",
  "tour_move",
  "tour_cancel",
  "tour_interest",
] as const;
export const STOP_REASONS = [
  "end_turn",
  "tool_use",
  "max_tokens",
  "stop_sequence",
  "error",
  "other",
] as const;
export const SURFACES = ["http", "cli", "mcp"] as const;
export { RISKS };
export const OUTCOMES = ["ok", "error"] as const;
export const DELIVERY_OUTCOMES = ["delivered", "retry", "failed"] as const;
export const RECOGNITION_REASONS = [
  "none",
  "disabled",
  "invalid_number",
  "no_match",
  "shared",
  "other_property",
  "work_phone",
  "suppressed",
  "stale",
  "no_first_name",
  "timeout",
  "error",
  "rejected",
  "not_recognized",
  "other",
] as const;
export const LOOKUP_METHODS = ["caller_id", "stated_name_unit"] as const;
export const LOOKUP_RESULTS = ["matched", "not_found", "mismatch", "error"] as const;
export const ESCALATION_KINDS = ["person_in_danger", "life_safety", "property_emergency"] as const;
export const WORK_ORDER_SOURCES = ["agent", "triage", "api"] as const;
export const DOCUMENT_KINDS = [
  "policy",
  "lease",
  "vendor_list",
  "emergency_procedure",
  "faq",
  "other",
] as const;
export const TRIAGE_ERROR_KINDS = [
  "api",
  "validation",
  "did_not_submit",
  "refusal",
  "unexpected",
] as const;
export const CONNECTOR_KINDS = ["rentvine", "appfolio", "buildium"] as const;
export const LLM_TURN_ERROR_KINDS = [
  "overloaded",
  "rate_limited",
  "timeout",
  "auth",
  "invalid_request",
  "network",
  "aborted",
  "other",
] as const;
export type LlmTurnErrorKind = (typeof LLM_TURN_ERROR_KINDS)[number];
export const LOG_KINDS = [
  ...DOCUMENT_KINDS,
  ...TRIAGE_ERROR_KINDS,
  ...CONNECTOR_KINDS,
  ...LLM_TURN_ERROR_KINDS,
] as const;
export const LOG_EVENT_TYPES = [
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
  "approval.requested",
  "approval.decided",
] as const;
export const LOG_OUTCOMES = [
  "ok",
  "error",
  "delivered",
  "retry",
  "failed",
  "completed",
  "skipped",
] as const;
export const RETELL_SESSION_STOP_REASONS = [
  "watchdog",
  "invalid_frame",
  "lease_lost",
  "finalized",
  "drain",
  "shutdown",
  "socket_error",
  "sync_rejected",
  "stale_epoch",
  "publish_failed",
  "processing_failed",
  "identity_switch",
] as const;
export type RetellSessionStopReason = (typeof RETELL_SESSION_STOP_REASONS)[number];
export const LOG_REASONS = [
  ...HANDOFF_REASONS,
  "status_callback_missing",
  ...RETELL_SESSION_STOP_REASONS,
] as const;

export type AttributeKind =
  | { kind: "enum"; values: readonly string[] }
  | { kind: "bool" }
  | { kind: "count"; max: number }
  | { kind: "duration"; max: number }
  | { kind: "tokens" }
  | { kind: "model" }
  | { kind: "id" }
  | { kind: "hash" };

const enumOf = (values: readonly string[]): AttributeKind => ({ kind: "enum", values });
const count = (max: number): AttributeKind => ({ kind: "count", max });
const duration = (max: number): AttributeKind => ({ kind: "duration", max });
const TOKENS: AttributeKind = { kind: "tokens" };
const BOOL: AttributeKind = { kind: "bool" };
const MODEL: AttributeKind = { kind: "model" };
const ID: AttributeKind = { kind: "id" };
const HASH: AttributeKind = { kind: "hash" };

const CHANNEL = enumOf(CHANNELS);
const PROVIDER = enumOf(PROVIDERS);

export const USAGE_EVENTS = {
  "tangerine.call.started": {
    channel: CHANNEL,
    provider: PROVIDER,
    direction: enumOf(DIRECTIONS),
  },
  "tangerine.call.ended": {
    channel: CHANNEL,
    provider: PROVIDER,
    status: enumOf(CLOSED_STATUSES),
    duration_seconds: count(86_400),
    handoff_reason: enumOf(HANDOFF_REASONS),
    "caller.key": HASH,
  },
  "tangerine.caller.lookup": {
    channel: CHANNEL,
    method: enumOf(LOOKUP_METHODS),
    result: enumOf(LOOKUP_RESULTS),
    attempt: count(5),
  },
  "tangerine.tool.invoked": {
    tool: enumOf(TOOL_NAMES),
    outcome: enumOf(OUTCOMES),
    duration_ms: duration(60_000),
    channel: CHANNEL,
  },
  "tangerine.llm.turn": {
    model: MODEL,
    channel: CHANNEL,
    duration_ms: duration(300_000),
    first_token_ms: duration(60_000),
    input_tokens: TOKENS,
    output_tokens: TOKENS,
    cache_read_tokens: TOKENS,
    stop_reason: enumOf(STOP_REASONS),
    outcome: enumOf(OUTCOMES),
    speculative: enumOf(["adopted", "discarded"]),
    cache_write_tokens: TOKENS,
    usage_status: enumOf(["complete", "partial", "absent"]),
    purpose: enumOf(["opening_router"]),
  },
  "tangerine.triage.completed": {
    outcome: enumOf(["completed", "failed", "skipped"]),
    category: enumOf(CATEGORIES),
    urgency: enumOf(PRIORITIES),
    responsibility: enumOf(RESPONSIBILITIES),
    requires_vendor: BOOL,
    confidence: enumOf(["low", "medium", "high"]),
    model: MODEL,
    duration_ms: duration(300_000),
  },
  "tangerine.work_order.created": {
    priority: enumOf(PRIORITIES),
    category: enumOf(CATEGORIES),
    created_by: enumOf(WORK_ORDER_SOURCES),
    channel: CHANNEL,
  },
  "tangerine.escalation.raised": {
    kind: enumOf(ESCALATION_KINDS),
    handed_off: BOOL,
    callback_confirmed: BOOL,
    channel: CHANNEL,
  },
  "tangerine.operation.invoked": {
    operation: ID,
    surface: enumOf(SURFACES),
    risk: enumOf(RISKS),
    outcome: enumOf(OUTCOMES),
    duration_ms: duration(600_000),
  },
  "tangerine.webhook.delivery": {
    outcome: enumOf(DELIVERY_OUTCOMES),
    attempt: count(20),
    event_type: ID,
  },
  "tangerine.pms.sync": {
    kind: ID,
    outcome: enumOf(["ok", "error", "skipped"]),
    records: count(1_000_000),
    duration_ms: duration(1_800_000),
  },
} as const satisfies Record<string, Record<string, AttributeKind>>;

export type UsageEventName = keyof typeof USAGE_EVENTS;
export type UsageAttributes = Partial<Record<string, string | number | boolean>>;

export const USAGE_EVENT_NAMES = Object.keys(USAGE_EVENTS) as UsageEventName[];

export const USAGE_SCHEMA = "tangerine.usage.v1";

const GEN_AI_REQUEST = ["gen_ai.system", "gen_ai.request.model", "gen_ai.operation.name"] as const;
const GEN_AI_USAGE = [
  "gen_ai.usage.input_tokens",
  "gen_ai.usage.output_tokens",
  "gen_ai.usage.cache_read.input_tokens",
] as const;

export const SPANS = {
  conversation: ["channel", "provider", "direction"],
  "agent.turn": ["channel", "turn.index"],
  "llm.generate": [
    ...GEN_AI_REQUEST,
    ...GEN_AI_USAGE,
    "tangerine.speculative",
    "tangerine.physical_id",
  ],
  "llm.speculate": [
    "gen_ai.request.model",
    "tangerine.speculative",
    "tangerine.physical_id",
    "tangerine.speculation.outcome",
  ],
  "tool.*": ["tool", "outcome"],
  "caller.lookup": ["method", "result"],
  "triage.run": ["model", "outcome"],
  "triage.llm": [...GEN_AI_REQUEST, "gen_ai.request.iteration", ...GEN_AI_USAGE],
  "webhook.deliver": ["event_type", "attempt"],
  "http.request": ["http.request.method", "http.route", "http.response.status_code"],
  "operation.*": ["surface", "risk", "outcome"],
  "pms.sync": ["kind", "outcome"],
  "worker.tick": ["loop"],
} as const satisfies Record<string, readonly string[]>;

type SpanFamily = keyof typeof SPANS;
export type SpanName =
  | Exclude<SpanFamily, `${string}.*`>
  | `tool.${(typeof TOOL_NAMES)[number]}`
  | `operation.${string}`;
export type SpanFamilyOf<N extends SpanName> = N extends `tool.${string}`
  ? "tool.*"
  : N extends `operation.${string}`
    ? "operation.*"
    : N;
export type SpanAttributeKey<N extends SpanName> = (typeof SPANS)[SpanFamilyOf<N>][number];

export function spanFamily(name: SpanName): SpanFamily | undefined {
  if (name.startsWith("tool.")) {
    return TOOL_NAMES.some((tool) => name === `tool.${tool}`) ? "tool.*" : undefined;
  }
  if (name.startsWith("operation.")) {
    const id = name.slice("operation.".length);
    return id.length <= MAX_STRING_LENGTH && /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/.test(id)
      ? "operation.*"
      : undefined;
  }
  return Object.hasOwn(SPANS, name) ? (name as SpanFamily) : undefined;
}

export const LOG_ATTRIBUTE_KEYS = [
  "callId",
  "orgId",
  "provider",
  "module",
  "loop",
  "eventType",
  "deliveryId",
  "attempt",
  "operationId",
  "kind",
  "outcome",
  "reason",
  "errName",
  "port",
  "gapMs",
] as const;

export type LogAttributeKey = (typeof LOG_ATTRIBUTE_KEYS)[number];

export const LOG_ATTRIBUTE_KINDS: Record<LogAttributeKey, AttributeKind> = {
  callId: ID,
  orgId: ID,
  provider: PROVIDER,
  module: ID,
  loop: ID,
  eventType: enumOf(LOG_EVENT_TYPES),
  deliveryId: ID,
  attempt: count(20),
  operationId: ID,
  kind: enumOf(LOG_KINDS),
  outcome: enumOf(LOG_OUTCOMES),
  reason: enumOf(LOG_REASONS),
  errName: ID,
  port: count(65_535),
  gapMs: duration(600_000),
};

export const LOG_ERROR_ATTRIBUTE_KINDS: Record<"err.name" | "err.code", AttributeKind> = {
  "err.name": ID,
  "err.code": ID,
};

export const PROHIBITED_KEYS = [
  "title",
  "description",
  "summary",
  "body",
  "note",
  "transcript",
  "text",
  "message",
  "prompt",
  "completion",
  "address",
  "street",
  "unit",
  "unitLabel",
  "name",
  "firstName",
  "lastName",
  "resident",
  "tenantName",
  "phone",
  "fromNumber",
  "toNumber",
  "callerNumber",
  "callbackNumber",
  "smsNumber",
  "email",
  "recordingUrl",
  "recordingSid",
  "handoffData",
  "apiKey",
  "token",
  "secret",
  "password",
] as const;

export const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
export const MODEL_PATTERN =
  /^(?=.{1,64}(?![\s\S]))~?[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)?(?::[a-zA-Z0-9][a-zA-Z0-9._-]*)*(?![\s\S])/;
export const HASH_PATTERN = /^h:[0-9a-f]{16}$/;
export const MAX_STRING_LENGTH = 64;
