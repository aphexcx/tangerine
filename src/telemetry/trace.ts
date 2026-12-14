import {
  type Attributes,
  type AttributeValue,
  context,
  INVALID_SPAN_CONTEXT,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import { SPANS, type SpanAttributeKey, type SpanName, spanFamily } from "./catalog.js";
import { sanitizeModelAttributes } from "./shape.js";

const TRACER_NAME = "tangerine";

export function tracer() {
  return trace.getTracer(TRACER_NAME);
}

export type SpanAttributes<N extends SpanName> = Partial<
  Record<SpanAttributeKey<N>, AttributeValue>
>;

export interface CatalogSpan<N extends SpanName> extends Span {
  setAttribute(key: SpanAttributeKey<N>, value: AttributeValue): this;
  setAttributes(attributes: SpanAttributes<N>): this;
}

function declaredOnly<N extends SpanName>(
  declared: readonly string[],
  attributes: SpanAttributes<N>,
): Attributes {
  return sanitizeModelAttributes(
    Object.fromEntries(Object.entries(attributes).filter(([key]) => declared.includes(key))),
  );
}

class DeclaredSpan<N extends SpanName> implements CatalogSpan<N> {
  constructor(
    private readonly declared: readonly string[],
    private readonly span: Span,
  ) {}
  spanContext() {
    return this.span.spanContext();
  }
  setAttribute(key: SpanAttributeKey<N>, value: AttributeValue): this {
    return this.setAttributes({ [key]: value } as SpanAttributes<N>);
  }
  setAttributes(attributes: SpanAttributes<N>): this {
    this.span.setAttributes(declaredOnly(this.declared, attributes));
    return this;
  }
  addEvent(...args: Parameters<Span["addEvent"]>): this {
    this.span.addEvent(...args);
    return this;
  }
  addLink(...args: Parameters<Span["addLink"]>): this {
    this.span.addLink(...args);
    return this;
  }
  addLinks(...args: Parameters<Span["addLinks"]>): this {
    this.span.addLinks(...args);
    return this;
  }
  setStatus(...args: Parameters<Span["setStatus"]>): this {
    this.span.setStatus(...args);
    return this;
  }
  updateName(): this {
    return this;
  }
  end(...args: Parameters<Span["end"]>): void {
    this.span.end(...args);
  }
  isRecording(): boolean {
    return this.span.isRecording();
  }
  recordException(...args: Parameters<Span["recordException"]>): void {
    this.span.recordException(...args);
  }
}

export function startSpan<N extends SpanName>(
  name: N,
  attributes: SpanAttributes<N> = {},
  kind: SpanKind = SpanKind.INTERNAL,
): CatalogSpan<N> {
  const family = spanFamily(name);
  if (!family) {
    return new DeclaredSpan(
      [],
      trace.wrapSpanContext(trace.getSpanContext(context.active()) ?? INVALID_SPAN_CONTEXT),
    );
  }
  const declared = SPANS[family];
  return new DeclaredSpan(
    declared,
    tracer().startSpan(name, { kind, attributes: declaredOnly(declared, attributes) }),
  );
}

export async function withSpan<T>(span: Span, fn: () => Promise<T> | T): Promise<T> {
  try {
    return await context.with(trace.setSpan(context.active(), span), () => Promise.resolve(fn()));
  } catch (err) {
    recordFailure(span, err);
    throw err;
  } finally {
    span.end();
  }
}

export function whileSpanCurrent<T>(span: Span, fn: () => Promise<T> | T): Promise<T> {
  return context.with(trace.setSpan(context.active(), span), () => Promise.resolve(fn()));
}

export function recordFailure(span: Span, err: unknown): void {
  const name = err instanceof Error ? err.name || "Error" : "UnknownError";
  span.setStatus({ code: SpanStatusCode.ERROR, message: name.slice(0, 64) });
}
