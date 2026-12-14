import { type Span, SpanStatusCode, trace } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { expect, it, vi } from "vitest";
import { recordFailure, startSpan } from "../../src/telemetry/trace.js";

it("records a failure by its error class and never its message", () => {
  const setStatus = vi.fn();
  const span = { setStatus } as unknown as Span;
  recordFailure(span, new TypeError("lookup for +18435550106 failed"));
  recordFailure(span, "a thrown string");
  const long = new Error("x");
  long.name = "N".repeat(80);
  recordFailure(span, long);
  expect(setStatus.mock.calls).toEqual([
    [{ code: SpanStatusCode.ERROR, message: "TypeError" }],
    [{ code: SpanStatusCode.ERROR, message: "UnknownError" }],
    [{ code: SpanStatusCode.ERROR, message: "N".repeat(64) }],
  ]);
});

it("shapes model attributes before starting spans", async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  expect(trace.setGlobalTracerProvider(provider)).toBe(true);
  try {
    startSpan("llm.generate", {
      "gen_ai.request.model": "resident/123 Main Street",
      "gen_ai.system": "anthropic",
    }).end();
    startSpan("llm.generate", { "gen_ai.request.model": "meta-llama/llama_4:free" }).end();
    startSpan("llm.generate", { "gen_ai.request.model": "~openai/gpt-terra-latest" }).end();
    startSpan("llm.generate", { "gen_ai.request.model": "a".repeat(65) }).end();
    const spans = exporter.getFinishedSpans();
    expect(spans[0]?.attributes).toEqual({ "gen_ai.system": "anthropic" });
    expect(spans[1]?.attributes).toEqual({ "gen_ai.request.model": "meta-llama/llama_4:free" });
    expect(spans[2]?.attributes).toEqual({ "gen_ai.request.model": "~openai/gpt-terra-latest" });
    expect(spans[3]?.attributes).toEqual({});
  } finally {
    trace.disable();
    await provider.shutdown();
  }
});

it("drops a span attribute the catalog does not declare for that span", async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  expect(trace.setGlobalTracerProvider(provider)).toBe(true);
  try {
    const declared = {
      "gen_ai.request.model": "anthropic/claude-sonnet-5-5",
      "tangerine.speculative": true,
      "tangerine.physical_id": "p_1",
    };
    const span = startSpan("llm.speculate", { ...declared, resident: "Marcus Bell" } as never);
    span.setAttribute("tangerine.speculation.outcome", "adopted");
    span.setAttributes({ unit: "4B" } as never);
    span.end();
    expect(exporter.getFinishedSpans()[0]?.attributes).toEqual({
      ...declared,
      "tangerine.speculation.outcome": "adopted",
    });
  } finally {
    trace.disable();
    await provider.shutdown();
  }
});

it("exports only cataloged span families and keeps the original name", async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  expect(trace.setGlobalTracerProvider(provider)).toBe(true);
  try {
    const span: Span = startSpan("operation.doctor", { risk: "read" });
    span.updateName("not-in-the-catalog");
    span.end();
    startSpan("operation.invalid label").end();
    startSpan("tool.invalid" as never).end();
    startSpan("uncataloged" as never).end();
    expect(exporter.getFinishedSpans().map(({ name }) => name)).toEqual(["operation.doctor"]);
  } finally {
    trace.disable();
    await provider.shutdown();
  }
});
