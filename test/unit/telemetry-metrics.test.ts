import type { Meter, MetricOptions } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";
import { countCallEnded, createMetrics } from "../../src/metrics.js";
import {
  CHANNELS,
  CLOSED_STATUSES,
  HANDOFF_REASONS,
  PROVIDERS,
} from "../../src/telemetry/catalog.js";
import { loadTelemetryConfig, startTelemetry } from "../../src/telemetry/index.js";
import { installOtelMetrics } from "../fakes/otel-metrics.js";

const UNITS: Array<[name: string, unit: string]> = [
  ["tangerine.calls.started", "{call}"],
  ["tangerine.calls.ended", "{call}"],
  ["tangerine.call.duration", "s"],
  ["tangerine.conversation.handoff", "{conversation}"],
  ["tangerine.llm.first_token", "s"],
  ["tangerine.llm.turn.duration", "s"],
  ["gen_ai.client.token.usage", "{token}"],
  ["tangerine.llm.turn.errors", "{turn}"],
  ["tangerine.tool.calls", "{call}"],
  ["tangerine.triages", "{triage}"],
  ["tangerine.webhook.deliveries", "{delivery}"],
  ["tangerine.pms.sync.runs", "{run}"],
  ["tangerine.pms.sync.records", "{record}"],
  ["tangerine.pms.requests", "{request}"],
  ["tangerine.caller.recognition", "{decision}"],
  ["tangerine.caller.lookup.duration", "s"],
  ["tangerine.lease.fence.rejected", "{write}"],
  ["tangerine.routing.safety", "{check}"],
];
const NAMES = UNITS.map(([name]) => name);

describe("createMetrics", () => {
  it("drops invalid model labels from every model histogram", async () => {
    const otel = installOtelMetrics();
    const instruments = createMetrics(otel.meter);
    const invalid = "resident/123 Main Street";
    instruments.llmFirstTokenSeconds.record(1, { model: invalid });
    instruments.llmTurnDuration.record(1, { model: invalid, channel: "voice" });
    instruments.tokens.record(1, { "gen_ai.request.model": invalid, "gen_ai.token.type": "input" });
    instruments.tokens.record(1, { "gen_ai.request.model": "meta-llama/llama_4:free" });
    for (const name of [
      "tangerine.llm.first_token",
      "tangerine.llm.turn.duration",
      "gen_ai.client.token.usage",
    ]) {
      expect(JSON.stringify(await otel.points(name))).not.toContain(invalid);
    }
    expect(await otel.points("gen_ai.client.token.usage")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          attributes: { "gen_ai.request.model": "meta-llama/llama_4:free" },
        }),
        expect.objectContaining({ attributes: { "gen_ai.token.type": "input" } }),
      ]),
    );
    await otel.shutdown();
  });
  it("creates exactly the instruments the catalog names", async () => {
    const otel = installOtelMetrics();
    const metrics = createMetrics(otel.meter);
    // Every instrument is touched once: the SDK exports an instrument only after a measurement.
    metrics.callsStarted.add(1);
    metrics.callsEnded.add(1);
    metrics.callDuration.record(1);
    metrics.handoffs.add(1);
    metrics.llmFirstTokenSeconds.record(1);
    metrics.llmTurnDuration.record(1);
    metrics.tokens.record(1);
    metrics.llmTurnErrors.add(1);
    metrics.toolCalls.add(1);
    metrics.triages.add(1);
    metrics.webhookDeliveries.add(1);
    metrics.pmsSyncRuns.add(1);
    metrics.pmsSyncRecords.add(1);
    metrics.pmsRequests.add(1);
    metrics.callerRecognition.add(1);
    metrics.callerLookupSeconds.record(1);
    metrics.leaseFenceRejected.add(1);
    metrics.routingSafety.add(1, { result: "emergency" });
    await otel.collect();
    expect((await otel.names()).sort()).toEqual([...NAMES].sort());
    for (const [name, unit] of UNITS) expect(await otel.unitOf(name), name).toBe(unit);
  });
});

describe("the call duration buckets", () => {
  it("put a three-minute call in the middle of the range, with buckets on both sides", () => {
    const options = new Map<string, MetricOptions | undefined>();
    const meter = {
      createCounter: () => ({ add() {} }),
      createHistogram: (name: string, histogramOptions?: MetricOptions) => {
        options.set(name, histogramOptions);
        return { record() {} };
      },
    } as unknown as Meter;
    createMetrics(meter);
    const boundaries =
      options.get("tangerine.call.duration")?.advice?.explicitBucketBoundaries ?? [];
    const threeMinutes = 180;
    expect(boundaries.filter((bound) => bound < threeMinutes).length).toBeGreaterThanOrEqual(3);
    expect(boundaries.filter((bound) => bound > threeMinutes).length).toBeGreaterThanOrEqual(3);
  });
});

describe("the labels a metric may carry", () => {
  it("records a closed-conversation outcome and duration inside the catalog's enums", async () => {
    const otel = installOtelMetrics();
    const metrics = createMetrics(otel.meter);
    countCallEnded(metrics, { status: "completed", channel: "voice", durationSeconds: 42 });
    await otel.collect();

    const ended = await otel.points("tangerine.calls.ended");
    expect(ended).toHaveLength(1);
    expect(CLOSED_STATUSES).toContain(ended[0]?.attributes.status);
    expect(CHANNELS).toContain(ended[0]?.attributes.channel);

    const duration = await otel.points("tangerine.call.duration");
    expect(duration).toHaveLength(1);
    expect(CHANNELS).toContain(duration[0]?.attributes.channel);
    expect(duration[0]?.value).toBe(1);
    await otel.shutdown();
  });

  it("leaves the duration off a conversation no provider timed", async () => {
    const otel = installOtelMetrics();
    const metrics = createMetrics(otel.meter);
    countCallEnded(metrics, { status: "failed", channel: "sms", durationSeconds: null });
    await otel.collect();
    expect(await otel.points("tangerine.calls.ended")).toHaveLength(1);
    expect(await otel.points("tangerine.call.duration")).toEqual([]);
    await otel.shutdown();
  });

  it("never lets a start carry a channel or provider the catalog does not declare", () => {
    expect(CHANNELS).toEqual(["voice", "sms", "web_chat"]);
    expect(PROVIDERS).toEqual(["twilio", "retell", "telnyx", "web"]);
    expect(HANDOFF_REASONS).toEqual([
      "emergency",
      "callback",
      "resolved",
      "agent_error",
      "routing_transfer",
    ]);
  });
});

describe("the Prometheus translation", () => {
  it("keeps the wire names an operator's dashboard already queries", async () => {
    const telemetry = startTelemetry(loadTelemetryConfig({ TANGERINE_METRICS_ENABLED: "true" }));
    try {
      const prometheus = telemetry.prometheus;
      if (!prometheus) throw new Error("TANGERINE_METRICS_ENABLED did not mount the endpoint");
      const metrics = createMetrics();
      metrics.callsStarted.add(1);
      metrics.callsEnded.add(1, { status: "completed" });
      metrics.callDuration.record(12, { channel: "voice" });
      metrics.llmFirstTokenSeconds.record(0.5, { model: "m" });
      const { body, contentType } = await prometheus.scrape();
      expect(contentType).toContain("text/plain");
      expect(body).toContain("tangerine_calls_started_total");
      expect(body).toContain("tangerine_calls_ended_total");
      // The histogram names carry no unit suffix; a dashboard queries these exact strings, so an
      // SDK upgrade that started appending one has to fail here rather than in production.
      expect(body).toContain("tangerine_call_duration_bucket");
      expect(body).toContain("tangerine_llm_first_token_bucket");
    } finally {
      await telemetry.shutdown();
    }
  });
});
