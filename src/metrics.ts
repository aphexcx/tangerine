import { type Attributes, type Histogram, type Meter, metrics } from "@opentelemetry/api";
import type { Call } from "./db/schema.js";
import { sanitizeModelAttributes } from "./telemetry/shape.js";

function safeModelHistogram(histogram: Histogram): Histogram {
  return {
    record(value, attributes, context) {
      histogram.record(
        value,
        attributes ? sanitizeModelAttributes(attributes) : attributes,
        context,
      );
    },
  };
}

const SECONDS = "s";

const CALL_SECONDS = [5, 15, 30, 60, 120, 180, 300, 600, 1200];
const TURN_SECONDS = [0.5, 1, 2, 4, 8, 16, 30];
const FIRST_TOKEN_SECONDS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 8];
const TOKEN_BUCKETS = [16, 64, 256, 1024, 4096, 16384, 65536];

export function createMetrics(meter: Meter = metrics.getMeter("tangerine")) {
  const callsStarted = meter.createCounter("tangerine.calls.started", {
    description: "Conversations started, by channel and provider",
    unit: "{call}",
  });
  const callsEnded = meter.createCounter("tangerine.calls.ended", {
    description: "Calls ended, by status and channel",
    unit: "{call}",
  });
  const callDuration = meter.createHistogram("tangerine.call.duration", {
    description: "Call length in seconds",
    unit: SECONDS,
    advice: { explicitBucketBoundaries: CALL_SECONDS },
  });
  const handoffs = meter.createCounter("tangerine.conversation.handoff", {
    description: "Conversations that ended with a handoff, by reason",
    unit: "{conversation}",
  });
  const llmFirstTokenSeconds = meter.createHistogram("tangerine.llm.first_token", {
    description: "Latency from caller prompt to first streamed agent token",
    unit: SECONDS,
    advice: { explicitBucketBoundaries: FIRST_TOKEN_SECONDS },
  });
  const llmTurnDuration = meter.createHistogram("tangerine.llm.turn.duration", {
    description: "One model turn from request to last token",
    unit: SECONDS,
    advice: { explicitBucketBoundaries: TURN_SECONDS },
  });
  const tokens = meter.createHistogram("gen_ai.client.token.usage", {
    description: "Tokens consumed by a model call",
    unit: "{token}",
    advice: { explicitBucketBoundaries: TOKEN_BUCKETS },
  });
  const llmTurnErrors = meter.createCounter("tangerine.llm.turn.errors", {
    description: "Agent turns that failed",
    unit: "{turn}",
  });
  const toolCalls = meter.createCounter("tangerine.tool.calls", {
    description: "Agent tool invocations",
    unit: "{call}",
  });
  const triages = meter.createCounter("tangerine.triages", {
    description: "Triage results",
    unit: "{triage}",
  });
  const webhookDeliveries = meter.createCounter("tangerine.webhook.deliveries", {
    description: "Webhook delivery attempts",
    unit: "{delivery}",
  });
  const pmsSyncRuns = meter.createCounter("tangerine.pms.sync.runs", {
    description: "PMS sync passes, by connector kind and outcome",
    unit: "{run}",
  });
  const pmsSyncRecords = meter.createCounter("tangerine.pms.sync.records", {
    description: "Mirrored records applied, by connector kind, entity and action",
    unit: "{record}",
  });
  const pmsRequests = meter.createCounter("tangerine.pms.requests", {
    description: "Requests to a PMS API, by connector kind and status class",
    unit: "{request}",
  });
  const callerRecognition = meter.createCounter("tangerine.caller.recognition", {
    description: "Caller-ID recognition decisions at call start",
    unit: "{decision}",
  });
  const callerLookupSeconds = meter.createHistogram("tangerine.caller.lookup.duration", {
    description: "Time the caller-ID lookup held the greeting, bounded by its deadline",
    unit: SECONDS,
    advice: { explicitBucketBoundaries: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.15, 0.25] },
  });
  const leaseFenceRejected = meter.createCounter("tangerine.lease.fence.rejected", {
    description: "Writes refused because the session no longer owned the call's lease generation",
    unit: "{write}",
  });
  const routingSafety = meter.createCounter("tangerine.routing.safety", {
    description: "Routing safety checks that found an emergency or could not complete",
    unit: "{check}",
  });

  return {
    callsStarted,
    callsEnded,
    callDuration,
    handoffs,
    llmFirstTokenSeconds: safeModelHistogram(llmFirstTokenSeconds),
    llmTurnDuration: safeModelHistogram(llmTurnDuration),
    tokens: safeModelHistogram(tokens),
    llmTurnErrors,
    toolCalls,
    triages,
    webhookDeliveries,
    pmsSyncRuns,
    pmsSyncRecords,
    pmsRequests,
    callerRecognition,
    callerLookupSeconds,
    leaseFenceRejected,
    routingSafety,
  };
}

export type Metrics = ReturnType<typeof createMetrics>;

export function countCallEnded(
  metrics: Metrics,
  closed: Pick<Call, "status" | "channel" | "durationSeconds">,
): void {
  metrics.callsEnded.add(1, { status: closed.status, channel: closed.channel });
  if (closed.durationSeconds !== null) {
    metrics.callDuration.record(closed.durationSeconds, { channel: closed.channel });
  }
}

export function counted(
  counter: { add(value: number, attributes?: Attributes): void },
  attributes?: Attributes,
): void {
  counter.add(1, attributes);
}
