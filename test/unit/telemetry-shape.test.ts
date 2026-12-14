import { logs, metrics, SpanStatusCode, trace } from "@opentelemetry/api";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  type ReadableLogRecord,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTools } from "../../src/agent/tools.js";
import { EVENT_TYPES } from "../../src/db/schema.js";
import { RISKS as OPERATION_RISKS } from "../../src/operations/types.js";
import {
  type AttributeKind,
  MAX_STRING_LENGTH,
  USAGE_EVENTS,
  type UsageEventName,
} from "../../src/telemetry/catalog.js";
import { createLogSink } from "../../src/telemetry/logs.js";
import { shape } from "../../src/telemetry/shape.js";
import {
  callerKey,
  configureUsage,
  recordUsage,
  resetUsage,
  usageFromEvent,
} from "../../src/telemetry/usage.js";
import { installOtelMetrics, type OtelMetrics } from "../fakes/otel-metrics.js";

const REJECTED = "tangerine.telemetry.rejected";

const exporter = new InMemoryLogRecordExporter();
const logsProvider = new LoggerProvider({
  processors: [new SimpleLogRecordProcessor({ exporter })],
});
let otel: OtelMetrics;

beforeAll(() => {
  otel = installOtelMetrics();
  if (!logs.setGlobalLoggerProvider(logsProvider)) {
    throw new Error("a global logger provider is already registered in this file");
  }
  if (!metrics.setGlobalMeterProvider(otel.provider)) {
    throw new Error("a global meter provider is already registered in this file");
  }
});

afterAll(async () => {
  logs.disable();
  metrics.disable();
  await logsProvider.shutdown();
  await otel.shutdown();
});

beforeEach(() => {
  exporter.reset();
  resetUsage();
  configureUsage({ salt: null, enabled: true, logger: null });
});

function emit(name: UsageEventName, attributes: Record<string, unknown>): void {
  recordUsage(name, attributes as never);
}

async function lastRecord(): Promise<ReadableLogRecord> {
  await logsProvider.forceFlush();
  const records = exporter.getFinishedLogRecords();
  const record = records.at(-1);
  if (!record) throw new Error("nothing was emitted");
  return record;
}

async function rejectedCount(): Promise<number> {
  return otel.counter(REJECTED, { signal: "logs" });
}

describe("a usage event", () => {
  it("keeps every risk an operation can declare on an invoked operation", async () => {
    for (const risk of OPERATION_RISKS) {
      emit("tangerine.operation.invoked", {
        operation: "work-order.create",
        surface: "http",
        risk,
        outcome: "ok",
      });
      expect((await lastRecord()).attributes.risk).toBe(risk);
    }
  });
  it("accepts bounded provider-qualified models without allowing free text", async () => {
    emit("tangerine.llm.turn", { model: "anthropic/claude-sonnet-5-5" });
    expect((await lastRecord()).attributes.model).toBe("anthropic/claude-sonnet-5-5");
    emit("tangerine.llm.turn", { model: "resident/123 Main Street" });
    expect((await lastRecord()).attributes.model).toBeUndefined();
    emit("tangerine.llm.turn", { model: "meta-llama/llama_4-maverick:free" });
    expect((await lastRecord()).attributes.model).toBe("meta-llama/llama_4-maverick:free");
    emit("tangerine.llm.turn", { model: "openai/gpt-5.2:nitro:exacto" });
    expect((await lastRecord()).attributes.model).toBe("openai/gpt-5.2:nitro:exacto");
  });
  it("is a log record named by the catalog, versioned by the schema, with every value declared", async () => {
    recordUsage("tangerine.call.ended", {
      channel: "voice",
      provider: "retell",
      status: "completed",
      duration_seconds: 42,
      handoff_reason: "resolved",
    });
    const record = await lastRecord();
    expect(record.eventName).toBe("tangerine.call.ended");
    expect(record.severityNumber).toBe(9);
    expect(record.body).toBeUndefined();
    expect(record.attributes).toEqual({
      "event.schema": "tangerine.usage.v1",
      channel: "voice",
      provider: "retell",
      status: "completed",
      duration_seconds: 42,
      handoff_reason: "resolved",
    });
  });

  it("drops an attribute the catalog does not declare for it, and counts the drop", async () => {
    const before = await rejectedCount();
    emit("tangerine.call.started", { channel: "voice", resident: "Marcus Bell" });
    const record = await lastRecord();
    expect(record.attributes).toEqual({
      "event.schema": "tangerine.usage.v1",
      channel: "voice",
    });
    expect(await rejectedCount()).toBe(before + 1);
  });

  it("drops an attribute named after an inherited object key instead of treating it as declared", async () => {
    const before = await rejectedCount();
    emit("tangerine.call.started", { channel: "voice", constructor: "voice", toString: "voice" });
    expect(Object.keys((await lastRecord()).attributes)).toEqual(["event.schema", "channel"]);
    expect(await rejectedCount()).toBe(before + 2);
  });
});

describe("the shape gate", () => {
  const cases: Array<{ why: string; event: UsageEventName; key: string; value: unknown }> = [
    {
      why: "a phone number",
      event: "tangerine.call.ended",
      key: "caller.key",
      value: "+15551234567",
    },
    {
      why: "an email address",
      event: "tangerine.operation.invoked",
      key: "operation",
      value: "dana@example.com",
    },
    {
      why: "a street address",
      event: "tangerine.pms.sync",
      key: "kind",
      value: "12 Elm St, Unit 4B",
    },
    {
      why: "a free string over the attribute bound",
      event: "tangerine.llm.turn",
      key: "model",
      value: "x".repeat(100),
    },
    {
      why: "a value outside the declared enum",
      event: "tangerine.call.started",
      key: "channel",
      value: "carrier_pigeon",
    },
    {
      why: "a negative duration",
      event: "tangerine.tool.invoked",
      key: "duration_ms",
      value: -1,
    },
    {
      why: "a non-integer count",
      event: "tangerine.webhook.delivery",
      key: "attempt",
      value: 1.5,
    },
  ];

  it.each(cases)("drops $why and counts it", async ({ event, key, value }) => {
    const before = await rejectedCount();
    emit(event, { [key]: value });
    const record = await lastRecord();
    expect(record.eventName).toBe(event);
    expect(record.attributes[key]).toBeUndefined();
    expect(record.attributes["event.schema"]).toBe("tangerine.usage.v1");
    if (typeof value === "string") {
      expect(JSON.stringify(record.attributes)).not.toContain(value);
    }
    expect(await rejectedCount()).toBe(before + 1);
  });
});

describe("a tool call through the dispatcher", () => {
  it("emits one usage fact and moves one counter, so the metric and the record agree", async () => {
    const add = vi.fn();
    const tools = buildTools({
      db: {} as never,
      callStore: {} as never,
      ctx: {
        channel: "voice",
        callId: "call_1",
        orgId: "org_1",
        legacySessionValidated: true,
      } as never,
      log: pino({ level: "silent" }),
      metrics: { toolCalls: { add } } as never,
    });
    const result = await tools.run("end_call", {
      reason: "resolved",
      farewell: "Goodbye.",
      summary: null,
      callback_for: null,
    });
    expect(result.isError).toBe(false);
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(1, { tool: "end_call", outcome: "ok" });
    const record = await lastRecord();
    expect(record.eventName).toBe("tangerine.tool.invoked");
    expect(record.attributes).toMatchObject({ tool: "end_call", outcome: "ok", channel: "voice" });
    expect(typeof record.attributes.duration_ms).toBe("number");
  });

  it("gives the counter, the usage fact and the span one outcome for a call that ran, and none for input it refused", async () => {
    const spans = new InMemorySpanExporter();
    const tracer = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    });
    expect(trace.setGlobalTracerProvider(tracer)).toBe(true);
    try {
      const add = vi.fn();
      const tools = buildTools({
        db: {
          select: () => ({
            from: () => ({ where: async () => [{ id: "call_1", sessionConfigSnapshot: null }] }),
          }),
        } as never,
        callStore: {} as never,
        ctx: {
          channel: "voice",
          callId: "call_1",
          orgId: "org_1",
          property: { id: "prop_1", timezone: "UTC" },
          legacySessionValidated: true,
        } as never,
        log: pino({ level: "silent" }),
        metrics: { toolCalls: { add } } as never,
      });
      const outcomes = [];
      for (const [name, input] of [
        [
          "end_call",
          { reason: "resolved", farewell: "Goodbye.", summary: null, callback_for: null },
        ],
        [
          "create_work_order",
          {
            title: "Fix leaking sink",
            description: "Kitchen sink drips under the cabinet",
            category: "plumbing",
            priority: "routine",
            access_notes: null,
          },
        ],
        ["end_call", { reason: "not a reason" }],
      ] as const) {
        exporter.reset();
        spans.reset();
        add.mockClear();
        const result = await tools.run(name, input);
        outcomes.push({
          result: result.isError ? "error" : "ok",
          counter: add.mock.calls.map(([, attributes]) => attributes.outcome),
          usage: exporter
            .getFinishedLogRecords()
            .filter((record) => record.eventName === "tangerine.tool.invoked")
            .map((record) => record.attributes.outcome),
          span: spans
            .getFinishedSpans()
            .map((span) => (span.status.code === SpanStatusCode.ERROR ? "error" : "ok")),
        });
      }
      expect(outcomes).toEqual([
        { result: "ok", counter: ["ok"], usage: ["ok"], span: ["ok"] },
        { result: "error", counter: ["error"], usage: ["error"], span: ["error"] },
        { result: "error", counter: [], usage: [], span: [] },
      ]);
    } finally {
      trace.disable();
      await tracer.shutdown();
    }
  });
});

describe("the rejected-attribute counter", () => {
  it("declares the catalog's unit, so a backend reads it as a record count and not a bare number", async () => {
    emit("tangerine.call.started", { resident: "Marcus Bell" });
    expect(await otel.unitOf(REJECTED)).toBe("{record}");
  });
});

describe("the shape gate itself", () => {
  it("drops a string longer than an attribute may be, for a kind that would otherwise accept it", () => {
    const long: AttributeKind = { kind: "enum", values: ["a".repeat(MAX_STRING_LENGTH + 1)] };
    expect(shape(long, "a".repeat(MAX_STRING_LENGTH + 1))).toBeNull();
  });

  it("keeps a 64-character string and drops a 65-character one", () => {
    const values = ["a".repeat(64), "a".repeat(65)];
    const kind: AttributeKind = { kind: "enum", values };
    expect(shape(kind, "a".repeat(64))).toBe("a".repeat(64));
    expect(shape(kind, "a".repeat(65))).toBeNull();
  });

  it("accepts a person-linked hash only as h: and sixteen lowercase hex characters", () => {
    const hash: AttributeKind = { kind: "hash" };
    expect(shape(hash, "h:0123456789abcdef")).toBe("h:0123456789abcdef");
    for (const value of [
      "h:0123456789abcdef0",
      "h:0123456789ABCDEF",
      "h:0123456789abcde",
      "0123456789abcdef",
      "+18435550106",
    ]) {
      expect(shape(hash, value), value).toBeNull();
    }
  });

  it("declares the hash shape for the caller key and nothing else", () => {
    const hashed = Object.entries(USAGE_EVENTS).flatMap(([event, attributes]) =>
      Object.entries(attributes as Record<string, AttributeKind>)
        .filter(([, kind]) => kind.kind === "hash")
        .map(([key]) => `${event} ${key}`),
    );
    expect(hashed).toEqual(["tangerine.call.ended caller.key"]);
  });
});

describe("a rejected usage attribute", () => {
  it("is dropped without a throw and written to the local log", async () => {
    const debug = vi.fn();
    configureUsage({ salt: null, enabled: true, logger: { debug } as never });
    expect(() =>
      emit("tangerine.call.started", { channel: "carrier_pigeon", provider: { name: "x" } }),
    ).not.toThrow();
    const record = await lastRecord();
    expect(record.attributes).toEqual({ "event.schema": "tangerine.usage.v1" });
    expect(debug.mock.calls).toEqual([
      [
        { attribute: "channel", detail: "value does not match the declared shape" },
        "telemetry attribute rejected",
      ],
      [{ attribute: "provider", detail: "not a scalar" }, "telemetry attribute rejected"],
    ]);
  });
});

describe("the pino bridge", () => {
  const line = (entry: Record<string, unknown>) =>
    JSON.stringify({ level: 30, time: Date.now(), ...entry });

  it("promotes a declared, well-shaped context and drops the rest", async () => {
    const sink = createLogSink();
    sink.write(
      line({
        msg: "pms connection created",
        orgId: "org_1",
        provider: "Some Vendor Ltd",
        kind: "12 Elm St, Unit 4B",
        outcome: "ok",
        attempt: 2,
        port: 3000,
        status: "completed",
        err: { type: "TypeError", code: "E_BAD", message: "at +15551234567" },
      }),
    );
    const record = await lastRecord();
    expect(record.attributes).toEqual({
      orgId: "org_1",
      outcome: "ok",
      attempt: 2,
      port: 3000,
      "err.name": "TypeError",
      "err.code": "E_BAD",
    });
    expect(JSON.stringify(record.attributes)).not.toContain("Elm St");
    expect(record.attributes.status).toBeUndefined();
  });

  it("keeps a connector kind that is declared and a message that is not contact detail", async () => {
    const sink = createLogSink();
    sink.write(line({ msg: "pms connection created", kind: "rentvine" }));
    const record = await lastRecord();
    expect(record.attributes).toEqual({ kind: "rentvine" });
    expect(record.body).toBe("pms connection created");
  });

  it("keeps a message that carries a URL on stdout", async () => {
    const sink = createLogSink();
    for (const msg of [
      "fetching https://example.com/path",
      "socket open wss://cell.example.net/llm/abc123",
      "redirecting to example.com/reset/abc123",
      "connecting to token.cell.example.com",
      "fetching 192.0.2.1/path",
      "fetching https:example%2ecom/reset/synthetic-token",
      "fetching https:/example%2ecom/reset/synthetic-token",
      "fetching //localhost/reset/synthetic-token",
      "fetching data: text/plain,synthetic-token",
      "fetching file: /home/synthetic-user/private-path",
      "webhook delivery failed: retrying",
    ]) {
      sink.write(line({ msg, outcome: "error" }));
      const record = await lastRecord();
      expect(record.body).toBeUndefined();
      expect(record.attributes).toEqual({ outcome: "error" });
    }
    sink.write(line({ msg: "webhook delivery failed and will retry" }));
    expect((await lastRecord()).body).toBe("webhook delivery failed and will retry");
  });

  it("forwards a session stop reason and its frame gap, and drops a gap above the cap", async () => {
    const sink = createLogSink();
    const stop = {
      msg: "Retell session stopped",
      module: "retell",
      callId: "67a08e65-3680-4087-b62d-dab32db75e65",
      reason: "watchdog",
    };
    sink.write(line({ ...stop, level: 40, gapMs: 4250 }));
    const record = await lastRecord();
    expect(record.attributes).toEqual({
      callId: stop.callId,
      module: "retell",
      reason: "watchdog",
      gapMs: 4250,
    });
    expect(record.body).toBe("Retell session stopped");
    sink.write(line({ ...stop, level: 40, gapMs: 600_001 }));
    expect((await lastRecord()).attributes).toEqual({
      callId: stop.callId,
      module: "retell",
      reason: "watchdog",
    });
  });

  it("preserves the primary log when a URL-bearing exported body is omitted", async () => {
    const primary: string[] = [];
    const logger = pino(
      { level: "info" },
      pino.multistream([
        { stream: { write: (chunk: string) => primary.push(chunk) } },
        { stream: createLogSink() },
      ]),
    );
    const message = "fetching https:example%2ecom/reset/synthetic-token";
    logger.info({ outcome: "error" }, message);
    expect(primary).toHaveLength(1);
    expect(JSON.parse(primary[0] ?? "")).toMatchObject({ msg: message, outcome: "error" });
    const record = await lastRecord();
    expect(record.body).toBeUndefined();
    expect(record.attributes).toEqual({ outcome: "error" });
  });
});

describe("the usage projection of durable events", () => {
  it("records a usage fact for closed conversations, created work orders and triages, and nothing for any other event", async () => {
    const call = { channel: "voice", provider: "retell", status: "completed", durationSeconds: 42 };
    const data = {
      call,
      conversation: call,
      workOrder: { priority: "routine", category: "plumbing" },
      triage: { category: "plumbing", urgency: "routine", responsibility: "landlord" },
    };
    const projected: string[] = [];
    for (const type of EVENT_TYPES) {
      exporter.reset();
      usageFromEvent({ type, data });
      await logsProvider.forceFlush();
      if (exporter.getFinishedLogRecords().length > 0) projected.push(type);
    }
    expect(projected.sort()).toEqual([
      "call.completed",
      "call.triaged",
      "conversation.completed",
      "conversation.triaged",
      "work_order.created",
    ]);
  });
});

describe("the caller key through a durable event", () => {
  const completedCall = (fromNumber: string) => ({
    type: "call.completed",
    data: {
      call: {
        channel: "voice",
        provider: "retell",
        status: "completed",
        durationSeconds: 42,
        handoffReason: null,
        fromNumber,
      },
    },
  });

  it("emits a salted hash and never the number it came from", async () => {
    configureUsage({ salt: "salt-a", enabled: true, logger: null });
    usageFromEvent(completedCall("+18435550106"));
    const record = await lastRecord();
    expect(record.eventName).toBe("tangerine.call.ended");
    expect(record.attributes["caller.key"]).toMatch(/^h:[0-9a-f]{16}$/);
    expect(JSON.stringify(record.attributes)).not.toContain("+18435550106");
  });

  it("leaves the caller key off entirely without a salt", async () => {
    configureUsage({ salt: null, enabled: true, logger: null });
    usageFromEvent(completedCall("+18435550106"));
    const record = await lastRecord();
    expect(record.attributes["caller.key"]).toBeUndefined();
    expect(JSON.stringify(record.attributes)).not.toContain("+18435550106");
  });
});

describe("the caller key", () => {
  it("is absent without a salt, so a caller cannot be linked across events", () => {
    expect(callerKey("+18435550106")).toBeNull();
    configureUsage({ salt: null, enabled: true, logger: null });
    expect(callerKey("+18435550106")).toBeNull();
    expect(callerKey(null)).toBeNull();
  });

  it("is a salted digest with the one shape the catalog allows, and changes with the salt", () => {
    configureUsage({ salt: "salt-a", enabled: true, logger: null });
    const first = callerKey("+18435550106");
    expect(first).toMatch(/^h:[0-9a-f]{16}$/);
    expect(callerKey("+18435550106")).toBe(first);
    configureUsage({ salt: "salt-b", enabled: true, logger: null });
    const second = callerKey("+18435550106");
    expect(second).toMatch(/^h:[0-9a-f]{16}$/);
    expect(second).not.toBe(first);
  });
});
