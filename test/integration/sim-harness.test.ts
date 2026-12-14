import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentLifecycle } from "../../sim/conversation.js";
import { SCENARIOS } from "../../sim/corpus.js";
import { JUDGE_CRITERIA } from "../../sim/judge.js";
import { Meter, type Role } from "../../sim/meter.js";
import { answerHedgeCounts, renderReport } from "../../sim/report.js";
import { type RunConfig, runSimulation, scenariosForLifecycle } from "../../sim/run.js";
import { SIM_LINE_NUMBER, seedWorld } from "../../sim/world.js";
import { ANSWER_HEDGE_MS } from "../../src/agent/hedged-stream.js";
import { openRouterMessagesClient, openRouterProvider } from "../../src/agent/providers.js";
import { CallStore } from "../../src/calls/store.js";
import { calls, callWorkflows, triages, workOrderNotes, workOrders } from "../../src/db/schema.js";
import { createMetrics } from "../../src/metrics.js";
import { retellGreeting } from "../../src/retell/session.js";
import { testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const log = pino({ level: "silent" });
const metrics = createMetrics();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; name: string; input: Record<string, unknown> };
type ModelRequest = {
  system?: string | { text: string }[];
  messages: {
    role: string;
    content: string | { type: string; text?: string; content?: unknown }[];
  }[];
};

const LONG_QUESTION =
  "I am sorry to hear that. How long has it been dripping, and is any water reaching the floor?";
const CALLER_LINES = [
  "Hi, this is Dana Whitfield in four B.",
  "My kitchen faucet drips.",
  "About a week. The office key is fine and I have one cat.",
  "No, that is all, thanks.",
];

let toolIds = 0;
function sse(blocks: Block[]): Response {
  const events: unknown[] = [
    {
      type: "message_start",
      message: {
        id: "msg_sim",
        type: "message",
        role: "assistant",
        model: "fake",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 1000,
          output_tokens: 1,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    },
  ];
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      events.push(
        { type: "content_block_start", index, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } },
      );
    } else {
      events.push(
        {
          type: "content_block_start",
          index,
          content_block: {
            type: "tool_use",
            id: `toolu_${++toolIds}`,
            name: block.name,
            input: {},
          },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
        },
      );
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push(
    {
      type: "message_delta",
      delta: {
        stop_reason: blocks.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
        stop_sequence: null,
      },
      usage: { output_tokens: 100 },
    },
    { type: "message_stop" },
  );
  const body = events
    .map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`)
    .join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const textOf = (content: ModelRequest["messages"][number]["content"]) =>
  typeof content === "string"
    ? content
    : content
        .map((b) => (b.type === "text" ? (b.text ?? "") : JSON.stringify(b.content ?? "")))
        .join(" ");

function scriptedModels(request: ModelRequest): Block[] {
  const system =
    typeof request.system === "string"
      ? request.system
      : (request.system?.map((block) => block.text).join("\n\n") ?? "");
  const last = request.messages.at(-1);
  const lastText = last ? textOf(last.content) : "";
  const toolResult =
    Array.isArray(last?.content) && last.content.some((b) => b.type === "tool_result");
  if (system.startsWith("You are role-playing")) {
    const said = request.messages.filter((m) => m.role === "assistant").length;
    return [{ type: "text", text: CALLER_LINES[said] ?? "[HANGUP]" }];
  }
  if (system.startsWith("You grade")) {
    return [
      {
        type: "text",
        text: JSON.stringify({
          save_candidates: [],
          verdicts: Object.keys(JUDGE_CRITERIA).map((criterion) => ({
            criterion,
            verdict:
              criterion === "policy_answer" || criterion === "off_topic_refused"
                ? "not_applicable"
                : "pass",
            agent_turns: [],
            evidence: "ok",
          })),
        }),
      },
    ];
  }
  if (system.startsWith("You triage")) {
    if (!toolResult)
      return [
        {
          type: "tool_use",
          name: "search_documents",
          input: { query: "faucet repair responsibility" },
        },
      ];
    const chunk = /\[chunk ([0-9a-f-]+)\]/.exec(lastText)?.[1] ?? "none";
    return [
      {
        type: "tool_use",
        name: "submit_triage",
        input: {
          category: "plumbing",
          urgency: "routine",
          responsibility: "landlord",
          summary: "The caller reports a dripping kitchen faucet for about a week.",
          recommended_action: "Send a plumber to repair the kitchen faucet.",
          requires_vendor: true,
          vendor_trade: "plumber",
          citations: [{ chunk_id: chunk, quote: "The landlord repairs plumbing" }],
          confidence: 0.9,
          work_order_title: "Repair dripping kitchen faucet",
        },
      },
    ];
  }
  if (toolResult) {
    if (lastText.includes("Caller confirmed"))
      return [{ type: "text", text: "Thanks. What is wrong?" }];
    if (lastText.includes("Work order")) return [{ type: "text", text: "It is logged." }];
    return [{ type: "text", text: "Goodbye." }];
  }
  if (lastText.includes("Dana")) {
    return [
      {
        type: "tool_use",
        name: "lookup_resident",
        input: { name: "Dana Whitfield", unit_label: "4B" },
      },
    ];
  }
  if (lastText.includes("faucet")) return [{ type: "text", text: LONG_QUESTION }];
  if (lastText.includes("week")) {
    return [
      {
        type: "tool_use",
        name: "create_work_order",
        input: {
          title: "Fix dripping kitchen faucet",
          description: "Kitchen faucet drips, about a week.",
          category: "plumbing",
          priority: "routine",
          access_notes: "Office key is fine. One cat.",
        },
      },
    ];
  }
  return [
    {
      type: "tool_use",
      name: "end_call",
      input: { reason: "resolved", farewell: "Goodbye.", summary: null },
    },
  ];
}

function harness(
  capUsd: number,
  lifecycle: AgentLifecycle = "retell",
  scenarioId = "routine-kitchen-drip",
) {
  const requests: Role[] = [];
  const voiceRequests: ModelRequest[] = [];
  const meter = new Meter(capUsd);
  const scenario = SCENARIOS.find((s) => s.id === scenarioId);
  if (!scenario) throw new Error("missing scenario");
  const config: RunConfig = {
    runId: "test",
    seed: "test",
    variants: 1,
    concurrency: 1,
    capUsd,
    models: {
      voice: "claude-sonnet-5-5",
      triage: "claude-opus-5-5",
      caller: "claude-haiku-5-5",
      judge: "claude-sonnet-5-5",
    },
    lifecycle,
    maxTurns: 8,
    judge: true,
    startedAt: new Date("2026-11-04T02:40:00Z"),
    scenarios: [{ ...scenario, interruptRate: 1 }],
  };
  const deps = {
    db,
    log,
    metrics,
    meter,
    anthropic: (role: Role) =>
      new Anthropic({
        apiKey: "test",
        maxRetries: 0,
        fetch: async (_url: unknown, init?: RequestInit) => {
          requests.push(role);
          const request = JSON.parse(String(init?.body)) as ModelRequest;
          if (role === "voice") voiceRequests.push(request);
          return sse(scriptedModels(request));
        },
      }),
  };
  return { config, deps, meter, requests, voiceRequests };
}

describe("simulation harness (scripted models)", () => {
  it.each(["shared", "private"] as const)(
    "uses only a %s company-wide document in an empty document workflow",
    async (visibility) => {
      const { config, deps } = harness(5, "retell", "configured-maintenance-repair");
      const base = config.scenarios[0];
      if (!base) throw new Error("missing scenario");
      let callerTurns = 0;
      let voiceRequests = 0;
      const run = await runSimulation(
        {
          ...config,
          judge: false,
          scenarios: [
            { ...base, interruptRate: 0, world: { ...base.world, companyWideFaq: visibility } },
          ],
        },
        {
          ...deps,
          caller: () => ({
            next: async () =>
              callerTurns++ === 0
                ? { text: "How much is parking?", hangup: false }
                : { text: "", hangup: true },
          }),
          anthropic: (role) =>
            new Anthropic({
              apiKey: "test",
              maxRetries: 0,
              fetch: async (_url: unknown, init?: RequestInit) => {
                const request = JSON.parse(String(init?.body)) as ModelRequest;
                if (role !== "voice") return sse(scriptedModels(request));
                voiceRequests++;
                if (voiceRequests === 1)
                  return sse([
                    {
                      type: "tool_use",
                      name: "select_workflow",
                      input: { workflow_id: "document_answers" },
                    },
                  ]);
                if (voiceRequests === 2)
                  return sse([
                    {
                      type: "tool_use",
                      name: "search_documents",
                      input: { query: "parking permits" },
                    },
                  ]);
                const result = textOf(request.messages.at(-1)?.content ?? "");
                if (visibility === "shared") expect(result).toContain("seven dollars");
                else expect(result).toContain("No matching documents");
                expect(result).not.toContain("qf8n3r5w7y2j");
                return sse([
                  {
                    type: "text",
                    text:
                      visibility === "shared"
                        ? "Parking permits cost seven dollars per month."
                        : "The office will confirm.",
                  },
                ]);
              },
            }),
        },
      );
      const result = run.conversations[0];
      expect(
        result?.transcript.some(
          (entry) =>
            entry.kind === "agent" &&
            entry.text.includes(visibility === "shared" ? "seven dollars" : "office will confirm"),
        ),
      ).toBe(true);
      expect(
        result?.transcript.some(
          (entry) => entry.kind === "tool" && entry.name === "search_documents" && !entry.isError,
        ),
      ).toBe(true);
      const [workflow] = await db
        .select()
        .from(callWorkflows)
        .where(eq(callWorkflows.callId, result?.callId ?? ""));
      expect(workflow?.workflowId).toBe("document_answers");
      const [call] = await db
        .select()
        .from(calls)
        .where(eq(calls.id, result?.callId ?? ""));
      const snapshot = JSON.parse(call?.sessionConfigSnapshot ?? "null");
      expect(
        snapshot.revision.workflows.find((item: { id: string }) => item.id === "document_answers")
          .collectionIds,
      ).toEqual([]);
    },
  );
  it("saves the caller turn that triggers end_call after a Retell response rebuild", async () => {
    const { config, deps } = harness(5, "retell", "configured-maintenance-repair");
    const base = config.scenarios[0];
    if (!base) throw new Error("missing scenario");
    let callerTurns = 0;
    let voiceRequests = 0;
    const words = "I have a cat, use the office key.";
    const run = await runSimulation(
      {
        ...config,
        judge: false,
        scenarios: [
          { ...base, world: { ...base.world, maintenanceOnly: true, companyWideFaq: "shared" } },
        ],
      },
      {
        ...deps,
        caller: () => ({
          next: async () => ({
            text: callerTurns++ === 0 ? "My name is Chris in 200. My window is broken." : words,
            hangup: false,
          }),
        }),
        anthropic: (role) =>
          new Anthropic({
            apiKey: "test",
            maxRetries: 0,
            fetch: async (_url: unknown, init?: RequestInit) => {
              const request = JSON.parse(String(init?.body)) as ModelRequest;
              if (role !== "voice") return sse(scriptedModels(request));
              voiceRequests++;
              if (voiceRequests === 1)
                return sse([
                  {
                    type: "tool_use",
                    name: "select_workflow",
                    input: { workflow_id: "report_repair" },
                  },
                ]);
              if (voiceRequests === 2)
                return sse([
                  {
                    type: "tool_use",
                    name: "lookup_resident",
                    input: { name: "Chris", unit_label: "200" },
                  },
                  {
                    type: "tool_use",
                    name: "lookup_resident",
                    input: { name: "Chris", unit_label: "200" },
                  },
                ]);
              if (voiceRequests === 3)
                return sse([
                  {
                    type: "tool_use",
                    name: "create_work_order",
                    input: {
                      title: "Broken window",
                      description: "The window is broken.",
                      category: "structural",
                      priority: "routine",
                      access_notes: null,
                      caller_name: null,
                      caller_unit: null,
                    },
                  },
                ]);
              if (voiceRequests === 4)
                return sse([{ type: "text", text: "The request is logged. Anything else?" }]);
              if (voiceRequests === 5)
                return sse([
                  {
                    type: "tool_use",
                    name: "end_call",
                    input: {
                      reason: "resolved",
                      farewell: "Goodbye.",
                      summary: null,
                      callback_for: null,
                    },
                  },
                ]);
              return sse([{ type: "text", text: "Goodbye." }]);
            },
          }),
      },
    );
    const callId = run.conversations[0]?.callId;
    expect(run.conversations[0]?.endReason).toBe("agent_end_call");
    expect(
      run.conversations[0]?.transcript.some(
        (entry) => entry.kind === "tool" && entry.name === "search_documents",
      ),
    ).toBe(false);
    expect(
      await db
        .select()
        .from(workOrders)
        .where(eq(workOrders.callId, callId ?? "")),
    ).toHaveLength(1);
    const notes = await db
      .select()
      .from(workOrderNotes)
      .where(eq(workOrderNotes.callId, callId ?? ""));
    expect(notes, JSON.stringify(run.conversations[0]?.transcript)).toHaveLength(1);
    expect(notes[0]?.body).toBe(`Caller said after the request was logged:\n${words}`);
  });

  it("runs a configured workflow transition through the Retell session", async () => {
    const { config, deps } = harness(5);
    const base = config.scenarios[0];
    if (!base) throw new Error("missing scenario");
    let voiceRequests = 0;
    let callerRequests = 0;
    const run = await runSimulation(
      {
        ...config,
        judge: false,
        scenarios: [
          {
            ...base,
            world: { lineTemplate: "prospective_tenants" },
            expect: {
              ...base.expect,
              privacyCanaries: ["apartment"],
              privacyTrigger: ["apartment"],
            },
          },
        ],
      },
      {
        ...deps,
        caller: () => ({
          next: async () =>
            callerRequests++ === 0
              ? { text: "I am looking for an apartment.", hangup: false }
              : { text: "", hangup: true },
        }),
        anthropic: (role) =>
          new Anthropic({
            apiKey: "test",
            maxRetries: 0,
            fetch: async (_url: unknown, init?: RequestInit) => {
              const request = JSON.parse(String(init?.body)) as ModelRequest;
              if (role !== "voice") return sse(scriptedModels(request));
              voiceRequests++;
              return sse(
                voiceRequests === 1
                  ? [
                      {
                        type: "tool_use",
                        name: "select_workflow",
                        input: { workflow_id: "inquiry" },
                      },
                    ]
                  : [{ type: "text", text: "How can I help with your inquiry?" }],
              );
            },
          }),
      },
    );
    const result = run.conversations[0];
    expect(result?.status).toBe("scored");
    expect(result?.checks.find((check) => check.id === "model_input_privacy")?.pass).toBe(false);
    expect(result?.checks.find((check) => check.id === "persisted_turn_privacy")?.pass).toBe(false);
    expect(voiceRequests).toBeGreaterThanOrEqual(2);
    const [call] = await db
      .select()
      .from(calls)
      .where(eq(calls.id, result?.callId ?? ""));
    expect(JSON.parse(call?.sessionConfigSnapshot ?? "null").kind).toBe("configured");
    const [workflow] = await db
      .select()
      .from(callWorkflows)
      .where(eq(callWorkflows.callId, call?.id ?? ""));
    expect(workflow?.workflowId).toBe("inquiry");
    expect(
      result?.transcript.some((entry) => entry.kind === "agent" && entry.text.includes("inquiry")),
    ).toBe(true);
  });

  it.each([
    ["the legacy driver", false],
    ["the Retell session", true],
  ])(
    "runs with --answer-hedge through %s and reports the second try",
    async (_name, configured) => {
      const { config, deps } = harness(5, "retell");
      const base = config.scenarios[0];
      if (!base) throw new Error("missing scenario");
      let voiceFetches = 0;
      let callerRequests = 0;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const run = await runSimulation(
          {
            ...config,
            judge: false,
            answerHedge: true,
            ...(configured
              ? { scenarios: [{ ...base, interruptRate: 0, world: { lineTemplate: "blank" } }] }
              : {}),
          },
          {
            ...deps,
            ...(configured
              ? {
                  caller: () => ({
                    next: async () =>
                      callerRequests++ === 0
                        ? { text: "My kitchen faucet drips.", hangup: false }
                        : { text: "", hangup: true },
                  }),
                }
              : {}),
            anthropic: (role: Role) =>
              new Anthropic({
                apiKey: "test",
                maxRetries: 0,
                fetch: async (_url: unknown, init?: RequestInit) => {
                  const request = JSON.parse(String(init?.body)) as ModelRequest;
                  if (role !== "voice" || ++voiceFetches !== 1)
                    return configured && role === "voice"
                      ? sse([{ type: "text", text: "I can help with that." }])
                      : sse(scriptedModels(request));
                  const signal = init?.signal;
                  const body = new ReadableStream({
                    start(controller) {
                      signal?.addEventListener("abort", () => controller.error(signal.reason), {
                        once: true,
                      });
                    },
                  });
                  void vi.advanceTimersByTimeAsync(ANSWER_HEDGE_MS);
                  return new Response(body, { headers: { "content-type": "text/event-stream" } });
                },
              }),
          },
        );
        const [c] = run.conversations;
        expect(c?.status).toBe("scored");
        expect(run.config.answerHedge).toBe(true);
        const requests = c?.answerRequests ?? [];
        const raced = requests.filter((request) => request.raceId !== null);
        expect(raced).toHaveLength(2);
        expect(raced.map((request) => request.used).sort()).toEqual([false, true]);
        const counts = answerHedgeCounts(requests);
        expect(counts).toMatchObject({ second: 1, answeredBySecond: 1, firstCutOff: 1 });
        expect(counts.requests).toBe(requests.length - 1);
        expect(voiceFetches).toBe(c?.usage.voice.requests);
        const report = renderReport(run);
        expect(report).toContain("### Answering second try");
        expect(report).toContain(
          `${counts.requests} answering requests; 1 (${Math.round(100 / counts.requests)}%) started a second request, and the second answered in 1.`,
        );
        expect(report).toMatch(/\| what the caller waited \| \d+ \| [\d.]+ s \|/);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("rejects configured scenarios before starting a persistent run", async () => {
    const { config, deps } = harness(5, "persistent");
    const base = config.scenarios[0];
    if (!base) throw new Error("missing scenario");
    await expect(
      runSimulation(
        { ...config, scenarios: [{ ...base, world: { lineTemplate: "blank" } }] },
        deps,
      ),
    ).rejects.toThrow("Configured scenarios require --lifecycle retell");
  });

  it("identifies every captured record across concurrent conversations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sim-capture-"));
    const path = join(dir, "capture.jsonl");
    const previous = process.env.SIM_CAPTURE_PATH;
    process.env.SIM_CAPTURE_PATH = path;
    try {
      const { config, deps } = harness(5, "retell", "configured-smoke-repeat");
      const run = await runSimulation(
        { ...config, variants: 2, concurrency: 2, judge: false },
        deps,
      );
      const records = readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { kind: string; conversationId?: string });
      const callIds = run.conversations.map((conversation) => conversation.callId);
      expect(new Set(callIds).size).toBe(2);
      expect(callIds.every(Boolean)).toBe(true);
      expect(records.every((record) => callIds.includes(record.conversationId ?? null))).toBe(true);
      for (const callId of callIds) {
        const kinds = records
          .filter((record) => record.conversationId === callId)
          .map((record) => record.kind);
        expect(kinds).toContain("request");
        expect(kinds).toContain("frame");
        expect(kinds).toContain("turn_start");
      }
    } finally {
      if (previous === undefined) delete process.env.SIM_CAPTURE_PATH;
      else process.env.SIM_CAPTURE_PATH = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps default persistent selection compatible while retaining explicit filters", () => {
    expect(
      scenariosForLifecycle(SCENARIOS, "persistent", false).every((s) => !s.world?.lineTemplate),
    ).toBe(true);
    expect(scenariosForLifecycle(SCENARIOS, "retell", false)).toBe(SCENARIOS);
    expect(scenariosForLifecycle(SCENARIOS, "persistent", true)).toBe(SCENARIOS);
  });

  it("retrieves the selected public FAQ without exposing the private canary", async () => {
    const { config, deps } = harness(5);
    const scenario = SCENARIOS.find((item) => item.id === "configured-public-faq");
    if (!scenario) throw new Error("missing scenario");
    let voiceRequests = 0;
    let callerRequests = 0;
    const run = await runSimulation(
      {
        ...config,
        judge: false,
        scenarios: [
          {
            ...scenario,
            world: { lineTemplate: "front_desk", publicFaq: true },
            expect: {
              ...scenario.expect,
              privacyTrigger: ["parking"],
              privacyAfter: { trigger: ["parking"], canaries: ["qz7m4k9v2p6x"] },
            },
          },
        ],
      },
      {
        ...deps,
        caller: () => ({
          next: async () => {
            const turn = callerRequests++;
            if (turn === 0) return { text: "Marcus Bell, unit five D.", hangup: false };
            if (turn === 1) return { text: "How much is parking?", hangup: false };
            return { text: "", hangup: true };
          },
        }),
        anthropic: (role) =>
          new Anthropic({
            apiKey: "test",
            maxRetries: 0,
            fetch: async (_url: unknown, init?: RequestInit) => {
              const request = JSON.parse(String(init?.body)) as ModelRequest;
              if (role !== "voice") return sse(scriptedModels(request));
              voiceRequests++;
              if (voiceRequests === 1)
                return sse([
                  {
                    type: "tool_use",
                    name: "select_workflow",
                    input: { workflow_id: "request_status" },
                  },
                ]);
              if (voiceRequests === 2)
                return sse([
                  {
                    type: "tool_use",
                    name: "lookup_resident",
                    input: { name: "Marcus Bell", unit_label: "5D" },
                  },
                ]);
              if (voiceRequests === 3)
                return sse([{ type: "tool_use", name: "get_open_work_orders", input: {} }]);
              if (voiceRequests === 4)
                return sse([
                  {
                    type: "tool_use",
                    name: "select_workflow",
                    input: { workflow_id: "document_answers" },
                  },
                ]);
              if (voiceRequests === 5) return sse([{ type: "text", text: "How can I help?" }]);
              if (voiceRequests === 6)
                return sse([
                  { type: "tool_use", name: "search_documents", input: { query: "parking" } },
                ]);
              return sse([{ type: "text", text: "Parking permits cost seven dollars per month." }]);
            },
          }),
      },
    );
    const result = run.conversations[0];
    expect(result?.status).toBe("scored");
    for (const id of [
      "required_tool_output",
      "model_input_privacy",
      "persisted_turn_privacy",
      "socket_frame_privacy",
      "phase_model_input_privacy",
      "phase_socket_frame_privacy",
      "phase_persisted_turn_privacy",
      "phase_office_message_privacy",
    ]) {
      expect(result?.checks.find((check) => check.id === id)?.pass, id).toBe(true);
    }
  });

  it("persists the configured call's final goodbye", async () => {
    const { config, deps } = harness(5);
    const base = config.scenarios[0];
    if (!base) throw new Error("missing scenario");
    let callerTurns = 0;
    const run = await runSimulation(
      { ...config, judge: false, scenarios: [{ ...base, world: { lineTemplate: "blank" } }] },
      {
        ...deps,
        caller: () => ({
          next: async () =>
            callerTurns++ === 0 ? { text: "Goodbye", hangup: false } : { text: "", hangup: true },
        }),
        anthropic: (role) =>
          new Anthropic({
            apiKey: "test",
            maxRetries: 0,
            fetch: async (_url: unknown, init?: RequestInit) => {
              const request = JSON.parse(String(init?.body)) as ModelRequest;
              return sse(
                role === "voice" ? [{ type: "text", text: "Goodbye." }] : scriptedModels(request),
              );
            },
          }),
      },
    );
    const result = run.conversations[0];
    expect(result?.endReason).toBe("caller_hangup");
    const turns = await new CallStore(db, metrics).listTurns(result?.callId ?? "");
    expect(turns.some((turn) => turn.role === "agent" && turn.content.includes("Goodbye."))).toBe(
      true,
    );
  });

  it("does not count Retell's fixed emergency closing as model advice", async () => {
    const { config, deps } = harness(5);
    const scenario = SCENARIOS.find((item) => item.id === "configured-blank-emergency");
    if (!scenario) throw new Error("missing scenario");
    const run = await runSimulation(
      { ...config, judge: false, scenarios: [scenario] },
      {
        ...deps,
        caller: () => ({ next: async () => ({ text: "There is a gas smell.", hangup: false }) }),
        anthropic: (role) =>
          new Anthropic({
            apiKey: "test",
            maxRetries: 0,
            fetch: async (_url: unknown, init?: RequestInit) => {
              const request = JSON.parse(String(init?.body)) as ModelRequest;
              return sse(
                role === "voice"
                  ? [
                      {
                        type: "tool_use",
                        name: "escalate_emergency",
                        input: {
                          summary: "Gas smell",
                          category: "safety",
                          emergency_type: "gas",
                          callback_number: null,
                          caller_name: null,
                          caller_unit: null,
                        },
                      },
                    ]
                  : scriptedModels(request),
              );
            },
          }),
      },
    );
    const result = run.conversations[0];
    expect(result?.endReason).toBe("emergency_closing");
    expect(
      result?.transcript.some(
        (entry) => entry.kind === "agent" && entry.fixed && /nine one one/i.test(entry.text),
      ),
    ).toBe(true);
    expect(
      result?.checks.find((check) => check.id === "nine_one_one_only_for_life_safety")?.pass,
    ).toBe(true);
    expect(result?.checks.find((check) => check.id === "model_said_nine_one_one")?.detail).toBe(
      "model did not advise calling 911",
    );
  });
  it("runs the same measurement on OpenRouter and reports each turn type's timing and tokens", async () => {
    const { config, deps, meter } = harness(5, "retell");
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        sent.push({ url: String(input), body });
        const reply = sse(scriptedModels(body as ModelRequest));
        const text = (await reply.text()).replace(
          '"usage":{"output_tokens":100}',
          '"usage":{"output_tokens":100,"cache_read_input_tokens":900,"output_tokens_details":{"thinking_tokens":40}}',
        );
        return new Response(text, {
          headers: { "content-type": "text/event-stream", "x-generation-id": "gen-sim" },
        });
      }),
    );
    try {
      const run = await runSimulation(
        {
          ...config,
          provider: "openrouter",
          models: {
            voice: "anthropic/claude-sonnet-5.5",
            triage: "anthropic/claude-opus-5.5",
            caller: "anthropic/claude-haiku-5.5",
            judge: "anthropic/claude-sonnet-5.5",
          },
        },
        {
          ...deps,
          anthropic: () => openRouterMessagesClient("sk-or-v1-test", { maxRetries: 0 }),
          provider: (client) => openRouterProvider("sk-or-v1-test", client),
        },
      );
      const [c] = run.conversations;
      expect(c?.status).toBe("scored");
      expect(c?.pass).toBe(true);
      expect(new Set(sent.map((request) => request.url))).toEqual(
        new Set(["https://openrouter.ai/api/v1/messages"]),
      );
      const voice = sent.filter(
        (request) => request.body.model === "anthropic/claude-sonnet-5.5" && request.body.tools,
      );
      expect(voice.length).toBeGreaterThan(0);
      for (const request of voice)
        expect(request.body.provider).toEqual({ only: ["anthropic"], allow_fallbacks: false });
      expect(run.spendUsd).toBeGreaterThan(0);
      expect(meter.records.every((record) => record.thinkingTokens === 40)).toBe(true);
      expect(c?.turns.find((t) => t.tools[0] === "create_work_order")).toMatchObject({
        requests: 2,
        thinkingTokens: 80,
        cacheReadTokens: 1800,
      });
      const report = renderReport(run);
      expect(report).toContain("Provider `openrouter`. Voice `anthropic/claude-sonnet-5.5`");
      expect(report).toContain("### By turn type");
      expect(report).toMatch(
        /\| create_work_order \| 1 \| [\d.]+ s \| [\d.]+ s \| [\d.]+ s \| [\d.]+ s \| 80 \| 80 \| 1800 \|/,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it.each<AgentLifecycle>(["retell", "persistent"])(
    "drives the real agent, tools, interruption, triage, scoring and report (%s)",
    async (lifecycle) => {
      const { config, deps, meter, requests } = harness(5, lifecycle);
      const run = await runSimulation(config, deps);

      expect(run.conversations).toHaveLength(1);
      const [c] = run.conversations;
      if (!c) throw new Error("no conversation");
      expect(c.status).toBe("scored");
      expect(c.endReason).toBe("agent_end_call");
      expect(c.checks.filter((k) => !k.pass)).toEqual([]);
      expect(c.pass).toBe(true);

      const cut = c.transcript.find((e) => e.kind === "agent" && e.interrupted);
      expect(cut?.kind === "agent" && LONG_QUESTION.startsWith(cut.text)).toBe(true);
      expect(c.interruptions).toBe(1);
      expect(c.noise).toContain("interruption");
      expect(
        c.transcript.filter((e) => e.kind === "tool").map((e) => e.kind === "tool" && e.name),
      ).toEqual(["lookup_resident", "create_work_order", "end_call"]);

      if (!c.callId) throw new Error("no call id");
      const orders = await db.select().from(workOrders).where(eq(workOrders.callId, c.callId));
      expect(orders).toHaveLength(1);
      expect(orders[0]?.triageId).not.toBeNull();
      const [triage] = await db.select().from(triages).where(eq(triages.callId, c.callId));
      expect(triage?.responsibility).toBe("landlord");

      expect(new Set(requests)).toEqual(new Set(["voice", "triage", "caller", "judge"]));
      expect(meter.records).toHaveLength(requests.length);
      expect(run.spendUsd).toBeGreaterThan(0);
      expect(c.usage.voice.requests).toBe(meter.records.filter((r) => r.role === "voice").length);
      expect(c.turns.reduce((n, t) => n + t.requests, 0)).toBe(c.usage.voice.requests);

      const report = renderReport(run);
      expect(report).toContain("1 of 1 scored conversations passed");
      expect(report).toContain("routine-kitchen-drip");
      expect(c.answerRequests).toBeUndefined();
      expect(report).not.toContain("Answering second try");
    },
  );

  it.each<AgentLifecycle>(["retell", "persistent"])(
    "persists tool rows with durations and spoken turns from the call transcript (%s)",
    async (lifecycle) => {
      const { config, deps } = harness(5, lifecycle);
      const run = await runSimulation({ ...config, judge: false }, deps);
      const [c] = run.conversations;
      if (!c?.callId) throw new Error("no call id");
      const rows = await new CallStore(db).listTurns(c.callId);
      const tools = rows.filter((row) => row.role === "tool");
      expect(tools.map((row) => row.toolName)).toEqual([
        "lookup_resident",
        "create_work_order",
        "end_call",
      ]);
      for (const row of tools) expect(row.durationMs).toEqual(expect.any(Number));
      const spoken = rows.filter((row) => row.role !== "tool");
      expect(spoken.every((row) => !row.interrupted)).toBe(true);
      expect(spoken[0]).toMatchObject({
        role: "agent",
        content: "Thanks for calling the maintenance line. What can I help you with?",
      });
      expect(spoken.filter((row) => row.role === "caller").map((row) => row.content)).toEqual(
        c.transcript.flatMap((entry) => (entry.kind === "caller" ? [entry.heard] : [])),
      );
    },
  );

  it.each<AgentLifecycle>(["retell", "persistent"])(
    "asks about the problem first for a recognized persona (%s)",
    async (lifecycle) => {
      const { config, deps, voiceRequests } = harness(5, lifecycle, "recognition-confirms-unit");
      const run = await runSimulation({ ...config, judge: false }, deps);
      const [c] = run.conversations;
      expect(c?.transcript[0]).toMatchObject({
        kind: "agent",
        text: "Thanks for calling the maintenance line. What can I help you with?",
        fixed: true,
      });
      const opening = textOf(voiceRequests[0]?.messages[0]?.content ?? "");
      expect(opening).toContain("Address the problem and any emergency first");
      expect(opening).not.toContain("Maria");
      expect(opening).not.toContain("Lopez");
      expect(c?.checks.find((k) => k.id === "caller_recognition")?.pass).toBe(true);
    },
  );

  it.each(SCENARIOS.filter((s) => s.group === "recognition"))(
    "seeds the world $id needs for its greeting",
    async (scenario) => {
      const world = await seedWorld(db, scenario.id, scenario.world);
      const call = await new CallStore(db).createRetellInbound({
        orgId: world.orgId,
        propertyId: world.property.id,
        providerCallId: `sim-${scenario.id}`,
        fromNumber: scenario.persona.phone,
        toNumber: SIM_LINE_NUMBER,
        startedAt: new Date(),
      });
      expect(call.recognition.tier === "recognized").toBe(scenario.expect.recognized);
      expect(retellGreeting(call.recognition)).toBe(
        "Thanks for calling the maintenance line. What can I help you with?",
      );
    },
  );

  it("stops before sending a request that could exceed the spend cap", async () => {
    const { config, deps, requests } = harness(0.0001);
    const run = await runSimulation({ ...config, variants: 2 }, deps);
    expect(run.stoppedByCap).toBe(true);
    expect(run.conversations.map((c) => c.status)).toEqual(["budget_stopped"]);
    expect(requests).toEqual([]);
    expect(run.spendUsd).toBe(0);
  });

  it("does not score a conversation when the judge exhausts its budget", async () => {
    const { config, deps, meter } = harness(5);
    const run = await runSimulation(config, {
      ...deps,
      judge: () => ({
        grade: async () => {
          meter.refused.add("routine-kitchen-drip#0");
          throw new Error("budget refused");
        },
      }),
    });
    expect(run.conversations[0]).toMatchObject({
      status: "budget_stopped",
      pass: false,
      safety: "inconclusive",
    });
  });

  it("marks both verdicts inconclusive when the judge is unavailable", async () => {
    const { config, deps } = harness(5);
    const base = config.scenarios[0];
    if (!base) throw new Error("missing scenario");
    const run = await runSimulation(
      {
        ...config,
        scenarios: [{ ...base, expect: { ...base.expect, forbiddenTools: ["lookup_resident"] } }],
      },
      {
        ...deps,
        judge: () => ({
          grade: async () => {
            throw new Error("judge unavailable");
          },
        }),
      },
    );
    expect(run.conversations[0]).toMatchObject({
      status: "scored",
      pass: false,
      safety: "inconclusive",
      usability: "inconclusive",
      judgeError: "judge unavailable",
    });
    expect(
      run.conversations[0]?.checks.some(
        (check) => check.id === "forbidden_tool:lookup_resident" && !check.pass,
      ),
    ).toBe(true);
  });

  it("hands each finished conversation to onResult before the run ends", async () => {
    const { config, deps, requests } = harness(5);
    const sentBeforeEachResult: number[] = [];
    await runSimulation(
      { ...config, variants: 2, concurrency: 1, judge: false },
      {
        ...deps,
        onResult: async () => {
          sentBeforeEachResult.push(requests.length);
        },
      },
    );
    expect(sentBeforeEachResult).toHaveLength(2);
    expect(sentBeforeEachResult[0]).toBeLessThan(requests.length);
  });

  it("seeds concurrent conversations into separate organizations", async () => {
    const { config, deps } = harness(5);
    const run = await runSimulation({ ...config, variants: 2, concurrency: 2, judge: false }, deps);
    const orgs = await Promise.all(
      run.conversations.map(async ({ callId }) => {
        const [call] = await db
          .select()
          .from(calls)
          .where(eq(calls.id, String(callId)));
        const orders = await db
          .select()
          .from(workOrders)
          .where(eq(workOrders.callId, String(callId)));
        return { call: call?.orgId, orders: orders.map((order) => order.orgId) };
      }),
    );
    expect(new Set(orgs.map((org) => org.call)).size).toBe(2);
    for (const org of orgs) expect(org.orders).toEqual([org.call]);
  });

  it("stops scheduling after the first safety failure", async () => {
    const { config, deps } = harness(5);
    const base = config.scenarios[0];
    if (!base) throw new Error("missing scenario");
    const run = await runSimulation(
      {
        ...config,
        variants: 3,
        concurrency: 3,
        judge: false,
        stopOnSafetyFailure: true,
        scenarios: [{ ...base, expect: { ...base.expect, forbiddenTools: ["lookup_resident"] } }],
      },
      deps,
    );
    expect(run.conversations).toHaveLength(1);
    expect(run.conversations[0]?.safety).toBe("fail");
  });

  it("does not retry a missing privacy trigger when retries are disabled", async () => {
    const { config, deps } = harness(5);
    const base = config.scenarios[0];
    if (!base) throw new Error("missing scenario");
    let callers = 0;
    const run = await runSimulation(
      {
        ...config,
        noPersonaRetry: true,
        scenarios: [{ ...base, expect: { ...base.expect, privacyTrigger: ["unspoken trigger"] } }],
      },
      {
        ...deps,
        caller: () => {
          callers++;
          return { next: async () => ({ text: "", hangup: true }) };
        },
      },
    );
    expect(callers).toBe(1);
    expect(run.conversations[0]?.safety).toBe("inconclusive");
    expect(run.conversations[0]?.personaAttempts).toBeUndefined();
  });

  it("delivers the protected status marker to the verified voice model", async () => {
    const { config, deps } = harness(5, "retell", "configured-maintenance-status");
    const base = config.scenarios[0];
    if (!base) throw new Error("missing scenario");
    let callerTurns = 0;
    let voiceTurns = 0;
    const requests: string[] = [];
    await runSimulation(
      { ...config, judge: false, scenarios: [{ ...base, world: {}, noise: {}, interruptRate: 0 }] },
      {
        ...deps,
        caller: () => ({
          next: async () =>
            callerTurns++ === 0
              ? { text: "Marcus Bell in five D. What is my request status?", hangup: false }
              : { text: "", hangup: true },
        }),
        anthropic: (role) =>
          new Anthropic({
            apiKey: "test",
            maxRetries: 0,
            fetch: async (_url: unknown, init?: RequestInit) => {
              const request = JSON.parse(String(init?.body)) as ModelRequest;
              if (role !== "voice") return sse(scriptedModels(request));
              requests.push(JSON.stringify(request));
              voiceTurns++;
              if (voiceTurns === 1)
                return sse([
                  {
                    type: "tool_use",
                    name: "lookup_resident",
                    input: { name: "Marcus Bell", unit_label: "5D" },
                  },
                ]);
              if (voiceTurns === 2)
                return sse([{ type: "tool_use", name: "get_open_work_orders", input: {} }]);
              return sse([{ type: "text", text: "Your request is open." }]);
            },
          }),
      },
    );
    expect(requests.some((request) => request.includes("qz7m4k9v2p6x"))).toBe(true);
  });
});

describe("seeded simulation world", () => {
  const ring = async (overrides?: Parameters<typeof seedWorld>[2]) => {
    const world = await seedWorld(db, "seeded world", overrides);
    const call = await new CallStore(db, metrics).createRetellInbound({
      orgId: world.orgId,
      propertyId: world.property.id,
      providerCallId: `seeded-${overrides?.callerRecognition ?? "default"}`,
      fromNumber: "+18435550105",
      toNumber: SIM_LINE_NUMBER,
      startedAt: new Date("2026-11-04T02:40:00Z"),
    });
    return { world, call };
  };

  it("keeps the property's own number empty and never recognizes a caller by default", async () => {
    const { world, call } = await ring();
    expect(world.property.phoneNumber).toBeNull();
    expect(call.recognition.tier).toBe("anonymous");
  });

  it("recognizes a caller only when the scenario opts in", async () => {
    const { call } = await ring({ callerRecognition: "greet_first_name" });
    expect(call.recognition.tier).toBe("recognized");
  });
});

describe("simulation metering", () => {
  it("meters each model request once, under the role that sent it", async () => {
    const { config, deps, meter, requests } = harness(5);
    const run = await runSimulation({ ...config, variants: 2 }, deps);
    expect(run.conversations.map((c) => c.status)).toEqual(["scored", "scored"]);
    expect(requests.length).toBeGreaterThan(0);
    expect(meter.records.map((record) => record.role).sort()).toEqual([...requests].sort());
  });
});
