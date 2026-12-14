import { describe, expect, it, vi } from "vitest";
import {
  type CustomMessageAdapter,
  type CustomMessageDraft,
  runCustomMessage,
} from "../../src/agent/custom-message.js";
import { LINE_TEMPLATES, resolveLineSnapshot } from "../../src/lines/config.js";
import { legacyInquiryWorkflows } from "../fixtures/legacy-inquiry.js";

const template = LINE_TEMPLATES.find((item) => item.id === "prospective_tenants");
if (!template) throw new Error("missing template");
const snapshot = resolveLineSnapshot(
  {
    schemaVersion: 1,
    lineId: "line",
    propertyId: "property",
    revision: 1,
    name: "Line",
    workflows: legacyInquiryWorkflows(template.workflows),
  },
  "property",
);
const input = {
  body: "Interested in a home",
  callerStatedName: "Sam",
  callerStatedCallback: null,
  details: [
    { index: 0, value: "Sam" },
    { index: 1, value: "0000000000" },
    { index: 2, value: "2026-12-01" },
    { index: 3, value: 2 },
  ],
};

function harness() {
  let key = "first";
  const records = new Map<string, CustomMessageDraft>();
  const context: Parameters<Parameters<CustomMessageAdapter["transact"]>[0]>[0] = {
    snapshot,
    propertyId: "property",
    activeWorkflowId: "inquiry",
    identity: "not_attempted",
  };
  const adapter: CustomMessageAdapter = {
    async transact(run) {
      return run(context, async (draft) => {
        if (!records.has(key)) records.set(key, draft);
      });
    },
  };
  return {
    adapter,
    context,
    records,
    next() {
      key = "second";
    },
  };
}

describe("custom office message", () => {
  it("explains and logs invalid details without caller content, and accepts a stated date fallback", async () => {
    const h = harness();
    const warn = vi.fn();
    const range = {
      ...input,
      details: input.details.map((d) =>
        d.index === 2 ? { ...d, value: "June second to June fifth" } : d,
      ),
    };
    const result = await runCustomMessage(range, h.adapter, { warn });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("single date");
    expect(warn).toHaveBeenCalledWith(
      { reason: "invalid_detail", detailLabel: "Move-in date", detailType: "date" },
      "office message rejected",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("June");
    const fallback = {
      ...range,
      details: range.details.map((d) =>
        d.index === 2 ? { ...d, value: "Caller stated: June second to June fifth" } : d,
      ),
    };
    expect((await runCustomMessage(fallback, h.adapter, { warn })).isError).toBe(false);
    expect(h.records.get("first")?.details[2]).toEqual({
      label: "Move-in date",
      type: "text",
      value: "Caller stated: June second to June fifth",
    });
  });

  it("distinguishes a phone and date in either order from card data and credentials", async () => {
    const h = harness();
    const warn = vi.fn();
    expect(
      (
        await runCustomMessage({ ...input, body: "Call 555-201-0188 2027-06-02" }, h.adapter, {
          warn,
        })
      ).isError,
    ).toBe(false);
    expect(
      (
        await runCustomMessage({ ...input, body: "Call 2027-06-02 555-201-0188" }, h.adapter, {
          warn,
        })
      ).isError,
    ).toBe(false);
    for (const body of [
      "2027-06-02 555-201-0189",
      "555-201-0189 2027-06-02",
      "2027-06-02 (555) 201-0189",
      "2027-06-02 +15552010189",
    ])
      expect((await runCustomMessage({ ...input, body }, h.adapter, { warn })).isError).toBe(false);
    for (const [body, reason] of [
      ["4111 1111 1111 1111", "card_data"],
      ["3782 822463 10005", "card_data"],
      ["4111111111111111", "card_data"],
      ["202706025552010189", "card_data"],
      ["411111 555-201-0189", "card_data"],
      ["2027-06-02 4111 1111 1111 1111", "card_data"],
      ["4111 1111 1111 1111 2027-06-02", "card_data"],
      ["2222-01-01 1234 5670", "card_data"],
      ["6011-01-01 1234567899", "card_data"],
      ["6222-01-01 1234567894", "card_data"],
      ["password secret", "credentials"],
    ]) {
      const result = await runCustomMessage({ ...input, body }, h.adapter, { warn });
      expect(result.isError).toBe(true);
      expect(result.output).toContain("Do not collect");
      if (reason === "card_data") expect(result.output).toContain("phone numbers with hyphens");
      expect(warn).toHaveBeenLastCalledWith({ reason }, "office message rejected");
    }
  });

  it("logs fixed reasons for malformed input, missing fields, invalid callback, and save failures", async () => {
    const h = harness();
    const warn = vi.fn();
    for (const [value, adapter, reason] of [
      [{}, h.adapter, "invalid_input"],
      [{ ...input, details: input.details.slice(1) }, h.adapter, "missing_detail"],
      [{ ...input, callerStatedCallback: "not a phone" }, h.adapter, "invalid_callback"],
      [
        { ...input, details: [...input.details, { index: 9, value: "extra" }] },
        h.adapter,
        "unknown_detail",
      ],
      [input, undefined, "unavailable"],
      [
        input,
        {
          transact: async () => {
            throw new Error("private database error");
          },
        },
        "save_failed",
      ],
    ] as const) {
      const result = await runCustomMessage(value, adapter, { warn });
      expect(result.isError).toBe(true);
      expect(warn.mock.lastCall?.[0]).toMatchObject({ reason });
      expect(result.output).not.toContain("private database error");
    }
  });

  it("validates declared fields and reuses the server intent across retries and reconnects", async () => {
    const h = harness();
    expect((await runCustomMessage(input, h.adapter)).isError).toBe(false);
    expect((await runCustomMessage(input, h.adapter)).isError).toBe(false);
    expect(h.records.size).toBe(1);
    expect(h.records.get("first")?.details.map((d) => d.label)).toEqual([
      "Name",
      "Phone",
      "Move-in date",
      "Bedrooms",
    ]);
    h.next();
    expect((await runCustomMessage(input, h.adapter)).isError).toBe(false);
    expect(h.records.size).toBe(2);
  });

  it("fails closed for bad fields, credentials, and persistence errors", async () => {
    const h = harness();
    for (const bad of [
      { ...input, details: input.details.slice(1) },
      { ...input, details: [...input.details, { index: 9, value: "extra" }] },
      { ...input, details: [...input.details, input.details[0]] },
      {
        ...input,
        details: input.details.map((d) => (d.index === 2 ? { ...d, value: "2026-02-30" } : d)),
      },
      { ...input, details: input.details.map((d) => (d.index === 3 ? { ...d, value: "two" } : d)) },
      { ...input, body: "My password is secret" },
      { ...input, body: "4111 1111 1111 1111" },
      {
        ...input,
        details: input.details.map((d) => (d.index === 3 ? { ...d, value: 4111111111111111 } : d)),
      },
    ])
      expect((await runCustomMessage(bad, h.adapter)).isError).toBe(true);
    expect(h.records.size).toBe(0);
    expect(
      (
        await runCustomMessage(input, {
          transact: async () => {
            throw new Error("failure");
          },
        })
      ).isError,
    ).toBe(true);
    expect((await runCustomMessage(input, undefined)).isError).toBe(true);
  });

  it("rejects untrusted workflow, property, legacy snapshot and identity", async () => {
    const h = harness();
    h.context.propertyId = "other";
    expect((await runCustomMessage(input, h.adapter)).isError).toBe(true);
    h.context.propertyId = "property";
    h.context.activeWorkflowId = "emergencies";
    expect((await runCustomMessage(input, h.adapter)).isError).toBe(true);
    h.context.activeWorkflowId = "inquiry";
    h.context.snapshot = resolveLineSnapshot(undefined, "property");
    expect((await runCustomMessage(input, h.adapter)).isError).toBe(true);
    h.context.snapshot = structuredClone(snapshot);
    const workflow = h.context.snapshot.revision.workflows.find((w) => w.id === "inquiry");
    if (!workflow) throw new Error("missing workflow");
    workflow.identification = "required";
    expect((await runCustomMessage(input, h.adapter)).isError).toBe(true);
    h.context.identity = "verified";
    expect((await runCustomMessage(input, h.adapter)).isError).toBe(false);
  });
});
