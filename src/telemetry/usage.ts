import { createHmac } from "node:crypto";
import { type Attributes, logs, metrics, SeverityNumber } from "@opentelemetry/api";
import type { Logger } from "../logger.js";
import { type AttributeKind, USAGE_EVENTS, USAGE_SCHEMA, type UsageEventName } from "./catalog.js";
import { shape } from "./shape.js";

const REJECTED_METRIC = "tangerine.telemetry.rejected";

type UsageState = {
  salt: string | null;
  logger: Logger | null;
  enabled: boolean;
};

const state: UsageState = { salt: null, logger: null, enabled: false };
let rejectedCounter: ReturnType<ReturnType<typeof metrics.getMeter>["createCounter"]> | null = null;

export function configureUsage(input: {
  salt: string | null;
  enabled: boolean;
  logger?: Logger | null;
}): void {
  state.salt = input.salt;
  state.enabled = input.enabled;
  state.logger = input.logger ?? null;
}

export function resetUsage(): void {
  state.salt = null;
  state.logger = null;
  state.enabled = false;
  rejectedCounter = null;
}

function reject(attribute: string, detail: string): void {
  rejectedCounter ??= metrics.getMeter("tangerine").createCounter(REJECTED_METRIC, {
    description: "Attributes dropped by the telemetry shape gate",
    unit: "{record}",
  });
  rejectedCounter.add(1, { signal: "logs" });
  state.logger?.debug({ attribute, detail }, "telemetry attribute rejected");
}

type AllowedKeys<K extends UsageEventName> = keyof (typeof USAGE_EVENTS)[K] & string;

export function recordUsage<K extends UsageEventName>(
  name: K,
  attributes: Partial<Record<AllowedKeys<K>, string | number | boolean | null | undefined>>,
): void {
  if (!state.enabled) return;
  const spec: Record<string, AttributeKind> = USAGE_EVENTS[name];
  const record: Attributes = { "event.schema": USAGE_SCHEMA };
  for (const [key, value] of Object.entries(attributes as Record<string, unknown>)) {
    if (value === null || value === undefined) continue;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      reject(key, "not a scalar");
      continue;
    }
    const kind = Object.hasOwn(spec, key) ? spec[key] : undefined;
    if (!kind) {
      reject(key, "not declared for this event");
      continue;
    }
    const shaped = shape(kind, value);
    if (shaped === null) {
      reject(key, "value does not match the declared shape");
      continue;
    }
    record[key] = shaped;
  }
  logs.getLogger("tangerine.usage").emit({
    eventName: name,
    severityNumber: SeverityNumber.INFO,
    severityText: "INFO",
    timestamp: Date.now(),
    attributes: record,
  });
}

export function callerKey(value: string | null | undefined): string | null {
  if (!state.salt || !value) return null;
  const digest = createHmac("sha256", state.salt).update(value).digest("hex").slice(0, 16);
  return `h:${digest}`;
}

export function confidenceBucket(confidence: number): "low" | "medium" | "high" {
  if (confidence < 0.5) return "low";
  if (confidence < 0.8) return "medium";
  return "high";
}

type DurableEvent = {
  type: string;
  data: Record<string, unknown>;
  operationId?: string | null;
  origin?: "agent" | "triage" | "api" | undefined;
  channel?: string | undefined;
};

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

export function usageFromEvent(event: DurableEvent): void {
  const data = event.data;
  switch (event.type) {
    case "call.completed":
    case "conversation.completed": {
      const conversation = object(data.call) ?? object(data.conversation);
      if (!conversation) return;
      recordUsage("tangerine.call.ended", {
        channel: conversation.channel as string,
        provider: conversation.provider as string,
        status: conversation.status as string,
        duration_seconds: integer(conversation.durationSeconds),
        handoff_reason: (conversation.handoffReason as string | null) ?? undefined,
        "caller.key": callerKey(conversation.fromNumber as string | null) ?? undefined,
      });
      return;
    }
    case "work_order.created": {
      const order = object(data.workOrder);
      if (!order) return;
      recordUsage("tangerine.work_order.created", {
        priority: order.priority as string,
        category: order.category as string,
        created_by: event.origin ?? (event.operationId === "work-order.create" ? "api" : "agent"),
        channel: event.channel ?? (object(data.call)?.channel as string | undefined),
      });
      return;
    }
    case "call.triaged":
    case "conversation.triaged": {
      const triage = object(data.triage);
      if (!triage) return;
      recordUsage("tangerine.triage.completed", {
        outcome: "completed",
        category: triage.category as string,
        urgency: triage.urgency as string,
        responsibility: triage.responsibility as string,
        requires_vendor: Boolean(triage.requiresVendor),
        confidence: confidenceBucket(Number(triage.confidence ?? 0)),
        model: triage.model as string,
      });
      return;
    }
    default:
      return;
  }
}

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

export const CATALOG_EVENTS = USAGE_EVENTS;
