import assert from "node:assert/strict";
import type { Scenario } from "../lib/scenario.js";

export const otlpOperation: Scenario = {
  name: "otlp-operation",
  summary: "Delete a synthetic document and receive its correlated usage event and operation span.",
  proves: ["api.document.delete", "telemetry.operation-otlp"],
  line: { kind: "legacy" },
  env: {
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://fakes:4010",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    OTEL_METRICS_EXPORTER: "none",
    OTEL_BSP_SCHEDULE_DELAY: "200",
    OTEL_BLRP_SCHEDULE_DELAY: "200",
  },
  async run({ cell, observe }) {
    const doc = await cell.api<{ id: string }>("POST", "/documents", {
      propertyId: cell.propertyId,
      title: "Synthetic draft policy",
      kind: "policy",
      content: "Synthetic policy text.",
    });
    const path = `/documents/${doc.id}`;
    await cell.api("DELETE", path);
    await assert.rejects(cell.api("GET", path), { status: 404 });
    let receipt: unknown = null;
    const deadline = Date.now() + 5000;
    while (receipt === null && Date.now() < deadline) {
      const response = await fetch(`${cell.harness.fakesUrl}/__verify/otlp`, {
        headers: { "x-verify-token": cell.harness.controlToken },
      });
      assert.equal(response.status, 200);
      receipt = await response.json();
      if (receipt === null) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(receipt, "missing OTLP usage event or span for document.delete");
    assert.deepEqual(receipt, {
      event: {
        name: "tangerine.operation.invoked",
        operation: "document.delete",
        keys: ["duration_ms", "event.schema", "operation", "outcome", "risk", "surface"],
        schema: "tangerine.usage.v1",
        durationPresent: true,
        risk: true,
        surface: true,
        outcome: true,
      },
      span: {
        name: "operation.document.delete",
        keys: ["outcome", "risk", "surface"],
        risk: true,
        surface: true,
        outcome: true,
      },
      sameRequest: true,
    });
    observe("operationOtlp", receipt);
  },
};
