import { describe, expect, it } from "vitest";
import { OtlpCapture } from "../../verify/fakes/otlp.js";

const buffer = (value: unknown) => Buffer.from(JSON.stringify(value));

describe("the Verify OTLP receipt", () => {
  it.each([
    ["0".repeat(32), "1".repeat(16)],
    ["1".repeat(32), "0".repeat(16)],
  ])("does not correlate an invalid trace or parent span ID", (traceId, spanId) => {
    const capture = new OtlpCapture();
    capture.receive(
      "/v1/logs",
      buffer({
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    eventName: "tangerine.operation.invoked",
                    traceId,
                    spanId,
                    attributes: [{ key: "operation", value: { stringValue: "document.delete" } }],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    expect(capture.observation()).toBeNull();
    capture.receive(
      "/v1/traces",
      buffer({
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    name: "operation.document.delete",
                    traceId,
                    parentSpanId: spanId,
                    attributes: Array.from({ length: 30 }, () => ({ key: "unapproved" })),
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    expect(capture.observation()).toMatchObject({
      sameRequest: false,
      span: { keys: ["unexpected"] },
    });
  });
});
