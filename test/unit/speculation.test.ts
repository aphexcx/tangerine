import { describe, expect, it } from "vitest";
import { type ModelRequest, modelRequestKey, previewOutcome } from "../../src/agent/speculation.js";

const tool = {
  name: "end_call",
  description: "Ends the call.",
  input_schema: { type: "object" as const, properties: {} },
};
const key = modelRequestKey({
  system: "prompt",
  tools: [tool],
  messages: [{ role: "user", content: "hello" }],
});
const preview: ModelRequest = {
  workflowId: "report_repair",
  key,
  localTime: "Local time: 10:00",
  saved: "Saved in this call so far: nothing.",
  identity: null,
};

const reordered = {
  input_schema: { properties: {}, type: "object" },
  description: "Ends the call.",
  name: "end_call",
  strict: undefined,
} as unknown as typeof tool;

describe("modelRequestKey", () => {
  it("ignores key order and undefined fields but not content", () => {
    expect(
      modelRequestKey({
        messages: [{ content: "hello", role: "user" }],
        tools: [reordered],
        system: "prompt",
      }),
    ).toBe(key);
    expect(
      modelRequestKey({
        system: "prompt",
        tools: [tool],
        messages: [{ role: "user", content: "hello." }],
      }),
    ).not.toBe(key);
  });
});

describe("previewOutcome", () => {
  it.each([
    [{}, { result: "hit" }],
    [{ workflowId: "tours" }, { result: "miss", reason: "different_workflow" }],
    [{ localTime: "Local time: 10:01" }, { result: "miss", reason: "minute_rollover" }],
    [
      {
        key: "other" as ModelRequest["key"],
        saved: "Saved in this call so far: a repair request.",
      },
      { result: "miss", reason: "ledger_changed" },
    ],
    [
      { key: "other" as ModelRequest["key"], identity: { name: "Jane Doe", unit: "101" } },
      { result: "miss", reason: "identity_changed" },
    ],
    [{ key: "other" as ModelRequest["key"] }, { result: "miss", reason: "other" }],
  ])("compares the sent request %j", (change, outcome) => {
    expect(previewOutcome([preview], { ...preview, ...change })).toEqual(outcome);
  });
});
