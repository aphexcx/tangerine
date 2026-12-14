type Attribute = { key?: string; value?: { stringValue?: string; intValue?: string | number } };
type RecordShape = {
  attributes?: Attribute[];
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  eventName?: string;
  name?: string;
};

const eventName = "tangerine.operation.invoked";
const operation = "document.delete";
const spanName = "operation.document.delete";
const spanKeys = ["outcome", "risk", "surface"];
const eventKeys = ["duration_ms", "event.schema", "operation", ...spanKeys];

function attributes(record: RecordShape, allowed: readonly string[]) {
  const values = record.attributes ?? [];
  const keys = allowed.filter((key) => values.some((attr) => attr.key === key));
  if (keys.length !== values.length) keys.push("unexpected");
  return {
    keys: keys.sort(),
    risk: values.some((attr) => attr.key === "risk" && attr.value?.stringValue === "destructive"),
    surface: values.some((attr) => attr.key === "surface" && attr.value?.stringValue === "http"),
    outcome: values.some((attr) => attr.key === "outcome" && attr.value?.stringValue === "ok"),
  };
}

function id(value: string | undefined, length: number): string | null {
  return typeof value === "string" &&
    value.length === length &&
    /^[a-f0-9]+$/.test(value) &&
    /[1-9a-f]/.test(value)
    ? value
    : null;
}

function eventFields(record: RecordShape) {
  const values = record.attributes ?? [];
  const duration = values.find(({ key }) => key === "duration_ms")?.value?.intValue;
  return {
    name: eventName,
    operation,
    ...attributes(record, eventKeys),
    schema: values.some(
      ({ key, value }) => key === "event.schema" && value?.stringValue === "tangerine.usage.v1",
    )
      ? "tangerine.usage.v1"
      : null,
    durationPresent: /^\d{1,6}$/.test(String(duration)) && Number(duration) <= 600_000,
  };
}

export class OtlpCapture {
  private event:
    | { traceId: string | null; spanId: string | null; fields: ReturnType<typeof eventFields> }
    | undefined;
  private span:
    | { traceId: string | null; parentSpanId: string | null; fields: ReturnType<typeof attributes> }
    | undefined;

  receive(path: "/v1/logs" | "/v1/traces", raw: Buffer): void {
    if (path === "/v1/logs") {
      const { resourceLogs } = JSON.parse(raw.toString()) as {
        resourceLogs: { scopeLogs: { logRecords: RecordShape[] }[] }[];
      };
      for (const { scopeLogs } of resourceLogs)
        for (const { logRecords } of scopeLogs)
          for (const record of logRecords)
            if (
              record.eventName === eventName &&
              record.attributes?.some(
                ({ key, value }) => key === "operation" && value?.stringValue === operation,
              )
            ) {
              this.event = {
                traceId: id(record.traceId, 32),
                spanId: id(record.spanId, 16),
                fields: eventFields(record),
              };
            }
      return;
    }
    const { resourceSpans } = JSON.parse(raw.toString()) as {
      resourceSpans: { scopeSpans: { spans: RecordShape[] }[] }[];
    };
    for (const { scopeSpans } of resourceSpans)
      for (const { spans } of scopeSpans)
        for (const record of spans)
          if (record.name === spanName) {
            this.span = {
              traceId: id(record.traceId, 32),
              parentSpanId: id(record.parentSpanId, 16),
              fields: attributes(record, spanKeys),
            };
          }
  }

  observation() {
    const { event, span } = this;
    if (!event || !span) return null;
    return {
      event: event.fields,
      span: { name: spanName, ...span.fields },
      sameRequest: Boolean(
        event.traceId &&
          event.spanId &&
          event.traceId === span.traceId &&
          event.spanId === span.parentSpanId,
      ),
    };
  }
}
