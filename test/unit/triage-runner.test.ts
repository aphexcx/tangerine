import Anthropic from "@anthropic-ai/sdk";
import pino from "pino";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider } from "../../src/agent/providers.js";
import type { Db } from "../../src/db/client.js";
import { searchDocuments } from "../../src/documents/search.js";
import { TRIAGE_SYSTEM_PROMPT } from "../../src/triage/prompts.js";
import { ClaudeTriageRunner, TriageError } from "../../src/triage/runner.js";
import type { TriageInput } from "../../src/triage/types.js";

vi.mock("../../src/documents/search.js", () => ({ searchDocuments: vi.fn() }));

const search = vi.mocked(searchDocuments);
const log = pino({ level: "silent" });
const db = {} as Db;

const CHUNK = "11111111-1111-1111-1111-111111111111";
const DOC = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

const input: TriageInput = {
  orgId: "org-1",
  propertyId: "prop-1",
  text: "Caller: There is no hot water in my unit since last night.",
  context: { propertyName: "Maple Court", residentName: "Sam", unitLabel: "4B" },
};

function message(content: Anthropic.ContentBlock[], stop: Anthropic.StopReason): Anthropic.Message {
  return {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-test",
    content,
    stop_reason: stop,
    stop_sequence: null,
    stop_details: null,
    container: null,
    diagnostics: null,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_creation: null,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      inference_geo: null,
      output_tokens_details: null,
      server_tool_use: null,
      service_tier: null,
      speed: null,
    },
  };
}

const text = (t: string): Anthropic.TextBlock => ({ type: "text", text: t, citations: null });
const toolUse = (id: string, name: string, toolInput: unknown): Anthropic.ToolUseBlock => ({
  type: "tool_use",
  id,
  name,
  input: toolInput,
  caller: { type: "direct" },
});

const submitInput = (overrides: Record<string, unknown> = {}) => ({
  category: "plumbing",
  urgency: "urgent",
  responsibility: "landlord",
  summary: "No hot water since last night.",
  recommended_action: "Dispatch a plumber to inspect the water heater.",
  requires_vendor: true,
  vendor_trade: "plumber",
  citations: [
    { chunk_id: CHUNK, quote: "Water heater failures are the landlord's responsibility." },
  ],
  confidence: 0.85,
  work_order_title: "Inspect water heater",
  ...overrides,
});

function fakeAnthropic(script: Array<Anthropic.Message | Error>) {
  const requests: Anthropic.MessageCreateParams[] = [];
  const stream = vi.fn((params: Anthropic.MessageCreateParams) => {
    requests.push(structuredClone(params));
    const next = script.shift();
    if (!next) throw new Error("script exhausted");
    return {
      finalMessage: () => (next instanceof Error ? Promise.reject(next) : Promise.resolve(next)),
    };
  });
  return { client: { messages: { stream } } as unknown as Anthropic, requests };
}

function runner(script: Array<Anthropic.Message | Error>) {
  const { client, requests } = fakeAnthropic(script);
  return {
    runner: new ClaudeTriageRunner({ anthropic: client, db, model: "claude-test", log }),
    requests,
  };
}

beforeEach(() => {
  search.mockReset();
  search.mockResolvedValue([
    {
      chunkId: CHUNK,
      documentId: DOC,
      documentTitle: "Maintenance policy",
      documentKind: "policy",
      propertyId: null,
      content: "Water heater failures are the landlord's responsibility.",
      rank: 0.5,
    },
  ]);
});

describe("ClaudeTriageRunner", () => {
  it("preserves non-streaming triage handling of unknown stop reasons", async () => {
    const provider = {
      name: "openai",
      create: vi.fn().mockResolvedValue({
        ...message([toolUse("tu_1", "submit_triage", submitInput({ citations: [] }))], "end_turn"),
        stop_reason: "unknown",
      }),
    } as unknown as ModelProvider;
    const r = new ClaudeTriageRunner({ provider, db, model: "test", log });
    await expect(r.run(input)).resolves.toMatchObject({ category: "plumbing", urgency: "urgent" });
  });
  it("passes scoped property access through to document search", async () => {
    const { runner: r } = runner([
      message([toolUse("tu_1", "search_documents", { query: "water heater" })], "tool_use"),
      message([toolUse("tu_2", "submit_triage", submitInput())], "tool_use"),
    ]);
    await r.run({ ...input, allowedPropertyIds: ["prop-1"] });
    expect(search).toHaveBeenCalledWith(
      db,
      { orgId: "org-1", propertyId: "prop-1", allowedPropertyIds: ["prop-1"] },
      "water heater",
      6,
    );
  });
  it("searches, then submits: result carries the citation and the raw input", async () => {
    const { runner: r, requests } = runner([
      message(
        [
          text("Let me check the policy."),
          toolUse("tu_1", "search_documents", { query: "water heater" }),
        ],
        "tool_use",
      ),
      message([toolUse("tu_2", "submit_triage", submitInput())], "tool_use"),
    ]);
    const result = await r.run(input);

    expect(result.category).toBe("plumbing");
    expect(result.responsibility).toBe("landlord");
    expect(result.citations).toEqual([
      {
        documentId: DOC,
        chunkId: CHUNK,
        quote: "Water heater failures are the landlord's responsibility.",
      },
    ]);
    expect(result.model).toBe("claude-test");
    expect(result.raw).toEqual(submitInput());

    expect(search).toHaveBeenCalledWith(
      db,
      { orgId: "org-1", propertyId: "prop-1" },
      "water heater",
      6,
    );
    expect(requests).toHaveLength(2);

    const first = requests[0];
    expect(first?.model).toBe("claude-test");
    expect(first?.max_tokens).toBe(8000);
    expect(first?.system).toEqual([
      { type: "text", text: TRIAGE_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
    ]);
    expect(first?.output_config).toEqual({ effort: "high" });
    expect(first?.tools?.map((t) => ("name" in t ? t.name : null))).toEqual([
      "search_documents",
      "submit_triage",
    ]);
    expect(first).not.toHaveProperty("tool_choice");
    expect(first).not.toHaveProperty("thinking");
    expect(first?.messages).toHaveLength(1);
    expect(first?.messages[0]?.content).toContain("<request>");
    expect(first?.messages[0]?.content).toContain("Property: Maple Court");

    const second = requests[1];
    expect(second?.messages).toHaveLength(3);
    expect(second?.messages[1]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "Let me check the policy." },
        {
          type: "tool_use",
          id: "tu_1",
          name: "search_documents",
          input: { query: "water heater" },
        },
      ],
    });
    expect(second?.messages[2]).toEqual({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "tu_1",
          content: `[chunk ${CHUNK}] Maintenance policy (policy): Water heater failures are the landlord's responsibility.`,
        },
      ],
    });
  });

  it("downgrades responsibility when the quote is not in the cited chunk", async () => {
    const { runner: r } = runner([
      message([toolUse("tu_1", "search_documents", { query: "light bulbs" })], "tool_use"),
      message(
        [
          toolUse(
            "tu_2",
            "submit_triage",
            submitInput({
              citations: [{ chunk_id: CHUNK, quote: "Landlord covers all electrical fixtures" }],
            }),
          ),
        ],
        "tool_use",
      ),
    ]);
    const result = await r.run(input);
    expect(result.responsibility).toBe("unclear");
    expect(result.citations).toEqual([]);
  });

  it("downgrades responsibility when the model cites a chunk search never returned", async () => {
    const { runner: r } = runner([
      message([toolUse("tu_1", "search_documents", { query: "hot water" })], "tool_use"),
      message(
        [
          toolUse(
            "tu_2",
            "submit_triage",
            submitInput({ citations: [{ chunk_id: "not-a-chunk", quote: "x" }] }),
          ),
        ],
        "tool_use",
      ),
    ]);
    const result = await r.run(input);
    expect(result.responsibility).toBe("unclear");
    expect(result.citations).toEqual([]);
    expect(result.recommendedAction).toMatch(/\(no policy citation\)$/);
  });

  it("sends one system block for every call and carries the call's facts in the user turn", async () => {
    const other: TriageInput = {
      ...input,
      context: { propertyName: "Oak Terrace", residentName: "Ana", unitLabel: "7C" },
    };
    const { runner: r, requests } = runner([
      message([toolUse("tu_1", "submit_triage", submitInput())], "tool_use"),
      message([toolUse("tu_2", "submit_triage", submitInput())], "tool_use"),
    ]);
    await r.run(input);
    await r.run(other);

    expect(requests).toHaveLength(2);
    const system = requests[1]?.system;
    if (!Array.isArray(system)) throw new Error("no system blocks");
    const systemLines = system.flatMap((block) => block.text.split("\n"));
    expect(systemLines.filter((line) => line.includes("Oak Terrace"))).toEqual([]);
    expect(requests[1]?.system).toEqual(requests[0]?.system);
    expect(requests[1]?.messages[0]?.content).toContain("Property: Oak Terrace");
  });

  it("returns an error tool_result for bad search input and unknown tools, then continues", async () => {
    const { runner: r, requests } = runner([
      message(
        [toolUse("tu_1", "search_documents", { q: 1 }), toolUse("tu_2", "lookup_resident", {})],
        "tool_use",
      ),
      message(
        [
          toolUse(
            "tu_3",
            "submit_triage",
            submitInput({ responsibility: "unclear", citations: [] }),
          ),
        ],
        "tool_use",
      ),
    ]);
    const result = await r.run(input);
    expect(result.responsibility).toBe("unclear");
    expect(search).not.toHaveBeenCalled();
    const second = requests[1];
    const results = second?.messages[2]?.content as Anthropic.ToolResultBlockParam[];
    expect(results.map((b) => [b.tool_use_id, b.is_error])).toEqual([
      ["tu_1", true],
      ["tu_2", true],
    ]);
  });

  it("nudges once when the model ends without submitting, then accepts the submit", async () => {
    const { runner: r, requests } = runner([
      message([toolUse("tu_1", "search_documents", { query: "hot water" })], "tool_use"),
      message([text("The landlord is responsible.")], "end_turn"),
      message([toolUse("tu_2", "submit_triage", submitInput())], "tool_use"),
    ]);
    const result = await r.run(input);
    expect(result.urgency).toBe("urgent");
    expect(requests).toHaveLength(3);
    const third = requests[2];
    expect(third?.messages.at(-1)).toEqual({
      role: "user",
      content: "Call submit_triage now with your decision.",
    });
    expect(third?.messages.at(-2)).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "The landlord is responsible." }],
    });
  });

  it("fails retryable when the model never submits", async () => {
    const { runner: r, requests } = runner([
      message([text("Done.")], "end_turn"),
      message([text("Still done.")], "end_turn"),
    ]);
    const err = await r.run(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TriageError);
    const triageErr = err as TriageError;
    expect(triageErr.message).toBe("triage: model did not submit");
    expect(triageErr.kind).toBe("did_not_submit");
    expect(triageErr.retryable).toBe(true);
    expect(triageErr.retryLimit).toBe(2);
    expect(requests).toHaveLength(2);
  });

  it("returns validation issues to the model and accepts the corrected resubmit", async () => {
    const longQuote = "Water heater failures are the landlord's responsibility. ".repeat(6).trim();
    expect(longQuote.length).toBeGreaterThan(300);
    const { runner: r, requests } = runner([
      message(
        [
          toolUse("tu_1", "search_documents", { query: "water heater" }),
          toolUse(
            "tu_2",
            "submit_triage",
            submitInput({ citations: [{ chunk_id: CHUNK, quote: longQuote }] }),
          ),
        ],
        "tool_use",
      ),
      message([toolUse("tu_3", "submit_triage", submitInput())], "tool_use"),
    ]);
    const result = await r.run(input);
    expect(result.citations).toHaveLength(1);
    expect(requests).toHaveLength(2);
    const results = requests[1]?.messages[2]?.content as Anthropic.ToolResultBlockParam[];
    expect(results.map((b) => [b.tool_use_id, b.is_error ?? false])).toEqual([
      ["tu_1", false],
      ["tu_2", true],
    ]);
    expect(results[1]?.content).toMatch(/^Invalid submit_triage input: citations\.0\.quote: /);
    expect(results[1]?.content).toMatch(/call submit_triage again\.$/);
  });

  it("fails retryable when submit_triage is malformed twice in one run", async () => {
    const { runner: r, requests } = runner([
      message([toolUse("tu_1", "submit_triage", submitInput({ urgency: "asap" }))], "tool_use"),
      message([toolUse("tu_2", "submit_triage", submitInput({ urgency: "now" }))], "tool_use"),
    ]);
    const err = await r.run(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TriageError);
    expect((err as TriageError).kind).toBe("validation");
    expect((err as TriageError).retryable).toBe(true);
    expect((err as TriageError).message).toMatch(/urgency/);
    expect(requests).toHaveLength(2);
  });

  it("fails non-retryable on refusal", async () => {
    const { runner: r } = runner([message([], "refusal")]);
    const err = await r.run(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TriageError);
    expect((err as TriageError).kind).toBe("refusal");
    expect((err as TriageError).retryable).toBe(false);
  });

  it("stops after ten model turns", async () => {
    const script = Array.from({ length: 10 }, (_, i) =>
      message([toolUse(`tu_${i}`, "search_documents", { query: `q${i}` })], "tool_use"),
    );
    const { runner: r, requests } = runner(script);
    const err = await r.run(input).catch((e: unknown) => e);
    expect((err as TriageError).kind).toBe("did_not_submit");
    expect(requests).toHaveLength(10);
  });

  it("does not retry an Anthropic user abort", async () => {
    const { runner: r } = runner([new Anthropic.APIUserAbortError()]);
    await expect(
      r.run({ orgId: "org_1", propertyId: "prop_1", text: "Help", context: {} }),
    ).rejects.toMatchObject({ kind: "api", retryable: false });
  });

  it("classifies API errors: 5xx, 429 and connection errors retryable; 400 not", async () => {
    const cases: Array<[Error, boolean]> = [
      [
        new Anthropic.InternalServerError(
          500,
          { error: { type: "api_error" } },
          "overloaded",
          new Headers(),
        ),
        true,
      ],
      [
        new Anthropic.RateLimitError(
          429,
          { error: { type: "rate_limit_error" } },
          "slow down",
          new Headers(),
        ),
        true,
      ],
      [new Anthropic.APIConnectionError({ message: "socket hang up" }), true],
      [
        new Anthropic.BadRequestError(
          400,
          { error: { type: "invalid_request_error" } },
          "bad",
          new Headers(),
        ),
        false,
      ],
    ];
    for (const [apiErr, retryable] of cases) {
      const { runner: r } = runner([apiErr]);
      const err = await r.run(input).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TriageError);
      expect((err as TriageError).kind).toBe("api");
      expect((err as TriageError).retryable).toBe(retryable);
      expect((err as TriageError).cause).toBe(apiErr);
    }
  });

  it("lets non-API errors from search propagate unchanged", async () => {
    const boom = new Error("db down");
    search.mockRejectedValueOnce(boom);
    const { runner: r } = runner([
      message([toolUse("tu_1", "search_documents", { query: "x" })], "tool_use"),
    ]);
    await expect(r.run(input)).rejects.toBe(boom);
  });
});
