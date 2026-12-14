import type Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import { getExampleNumber } from "libphonenumber-js/max";
import examples from "libphonenumber-js/mobile/examples";
import pino from "pino";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMERGENCY_DEFINITION } from "../../src/agent/emergency.js";
import { OPENING_ROUTER_MODEL } from "../../src/agent/opening-router.js";
import type { ModelMessage, ModelProvider } from "../../src/agent/providers.js";
import { ClaudeVoiceAgentFactory } from "../../src/agent/voice-agent.js";
import { ENTRY_LISTINGS_LOADED, WORKFLOW_ENTRY_READS } from "../../src/agent/workflow-entry.js";
import { CallStore } from "../../src/calls/store.js";
import {
  callEmergencyIntents,
  callModelRequests,
  calls,
  callTurns,
  callWorkflowSwitches,
  listings,
} from "../../src/db/schema.js";
import { LINE_TEMPLATES, type LineRevision, validateLineRevision } from "../../src/lines/config.js";
import { callListingSearches } from "../../src/listings/call-searches.js";
import { RetellSession } from "../../src/retell/session.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const usage = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock("../../src/telemetry/usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/telemetry/usage.js")>()),
  recordUsage: (name: string, attributes: Record<string, unknown>) =>
    usage.push({ name, ...attributes }),
}));

const { db, sqlite } = testDb();
const store = new CallStore(db);
afterAll(() => sqlite.close());
beforeEach(async () => {
  usage.length = 0;
  await truncateAll(db);
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-16T15:00:05Z") });
});
afterEach(() => vi.useRealTimers());

const template = LINE_TEMPLATES.find((item) => item.id === "front_desk");
if (!template) throw new Error("Missing front desk template");
type Body = Anthropic.MessageCreateParamsNonStreaming;
type Script = {
  text?: string;
  tools?: { name: string; input: Record<string, unknown> }[];
  waitForAbort?: boolean;
  omitUsage?: boolean;
  cacheWriteTokens?: number;
  waitForStreams?: number;
  gate?: Promise<void>;
  fail?: () => void;
  firstEventDelayMs?: number;
  ignoreAbort?: boolean;
};
const NEVER = new Promise<void>(() => undefined);
type Stream = { workflow: string; body: Body; aborted: boolean; done: boolean };

function workflowOf(body: Body): string {
  const system =
    typeof body.system === "string"
      ? body.system
      : (body.system?.map((block) => block.text).join("\n\n") ?? "");
  return /Current server-selected workflow ID: "?([^".\n]+)"?\./.exec(system)?.[1] ?? "None";
}

async function run(options: {
  router?: boolean | "default";
  hedge?: boolean;
  hedgeLines?: ReadonlySet<string>;
  hedgeMs?: number;
  unconfigured?: boolean;
  route?: string;
  routerGate?: Promise<void>;
  opening?: Script | ((iteration: number) => Script);
  post?: (workflow: string, iteration: number, body: Body) => Script;
  transcript?: { role: "user" | "agent"; content: string }[];
  revision?: (propertyId: string) => LineRevision;
  responseTimeoutMs?: number;
  firstHoldPhraseMs?: number;
  closes?: boolean;
  destinationAllowed?: () => Promise<boolean>;
  during?: (
    session: RetellSession,
    streams: Stream[],
    lines: Record<string, unknown>[],
  ) => Promise<void>;
  afterResponse?: (state: {
    session: RetellSession;
    streams: Stream[];
    frames: Record<string, unknown>[];
    lines: Record<string, unknown>[];
  }) => Promise<void>;
  prepare?: (
    callId: string,
    orgId: string,
    propertyId: string,
    revision: LineRevision,
  ) => Promise<void>;
  beforeCommit?: (state: {
    session: RetellSession;
    streams: Stream[];
    frames: Record<string, unknown>[];
    callId: string;
    orgId: string;
    propertyId: string;
  }) => Promise<void>;
}) {
  const { orgId, propertyId } = await seedOrg(db);
  const call = await store.createRetellInbound({
    orgId,
    propertyId,
    providerCallId: "retell-speculation",
    fromNumber: "+15550100001",
    toNumber: "+15550100002",
    startedAt: new Date(),
  });
  const revision =
    options.revision?.(propertyId) ??
    validateLineRevision(
      {
        schemaVersion: 1,
        lineId: "front-desk",
        propertyId,
        revision: 1,
        name: template?.name,
        template: { id: template?.id, version: template?.version },
        workflows: template?.workflows,
      },
      new Set(),
    );
  if (!options.unconfigured)
    await db
      .update(calls)
      .set({ sessionConfigSnapshot: JSON.stringify({ kind: "configured", revision }) })
      .where(eq(calls.id, call.id));
  await options.prepare?.(call.id, orgId, propertyId, revision);
  const epoch = await store.ensureIdentityEpoch(call.id);
  const streams: Stream[] = [];
  const lines: Record<string, unknown>[] = [];
  const frames: Record<string, unknown>[] = [];
  let socketClosed = false;
  let callbackError: unknown;
  const iterations = new Map<string, number>();
  const routerRequests: Body[] = [];
  let session: RetellSession;
  const provider: ModelProvider = {
    name: "anthropic",
    classifyError: () => null,
    create: async (body, requestOptions) => {
      if (body.model !== OPENING_ROUTER_MODEL) throw new Error("Unexpected classifier request");
      routerRequests.push(structuredClone(body));
      if (options.routerGate)
        await Promise.race([
          options.routerGate,
          new Promise<void>((resolve) =>
            requestOptions?.signal?.addEventListener("abort", () => resolve(), { once: true }),
          ),
        ]);
      if (options.route === "error") throw new Error("router failed");
      if (options.route === "timeout")
        await new Promise((_, reject) =>
          requestOptions?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          }),
        );
      return {
        id: "msg-router",
        type: "message",
        role: "assistant",
        model: OPENING_ROUTER_MODEL,
        stop_reason: "tool_use",
        stop_sequence: null,
        container: null,
        diagnostics: null,
        stop_details: null,
        content: [
          {
            type: "tool_use",
            id: "route-1",
            name: "route",
            input: { workflow: options.route ?? "none" },
            caller: { type: "direct" },
          },
        ],
        usage: {
          input_tokens: 700,
          output_tokens: 12,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_creation: null,
          inference_geo: null,
          server_tool_use: null,
          service_tier: null,
          output_tokens_details: null,
          speed: null,
        },
      };
    },
    stream(body, requestOptions) {
      const workflow = workflowOf(body);
      const iteration = iterations.get(workflow) ?? 0;
      iterations.set(workflow, iteration + 1);
      const opening = workflow === "None";
      const script = opening
        ? typeof options.opening === "function"
          ? options.opening(iteration)
          : iteration === 0
            ? (options.opening ?? {
                tools: [{ name: "select_workflow", input: { workflow_id: "report_repair" } }],
              })
            : { text: "SECOND_ANSWER" }
        : (options.post?.(workflow, iteration, body) ?? { text: `ANSWER_${workflow}` });
      const record: Stream = { workflow, body: structuredClone(body), aborted: false, done: false };
      streams.push(record);
      let release: () => void = () => undefined;
      const aborted = new Promise<void>((resolve) => {
        release = resolve;
      });
      const abort = () => {
        record.aborted = true;
        release();
      };
      requestOptions?.signal?.addEventListener("abort", abort, { once: true });
      if (requestOptions?.signal?.aborted) abort();
      const messageUsage: Anthropic.Usage = {
        input_tokens: 100,
        output_tokens: 10,
        cache_read_input_tokens: 40,
        cache_creation_input_tokens: script.cacheWriteTokens ?? 0,
        cache_creation: null,
        inference_geo: null,
        server_tool_use: null,
        service_tier: null,
        output_tokens_details: null,
        speed: null,
      };
      const message: ModelMessage = {
        id: `msg-${streams.length}`,
        type: "message",
        role: "assistant",
        model: "test-model",
        stop_reason: script.tools?.length ? "tool_use" : "end_turn",
        stop_sequence: null,
        container: null,
        diagnostics: null,
        stop_details: null,
        content: [
          ...(script.text ? [{ type: "text" as const, text: script.text, citations: null }] : []),
          ...(script.tools ?? []).map((tool, index) => ({
            type: "tool_use" as const,
            id: `tool-${streams.length}-${index}`,
            name: tool.name,
            input: tool.input,
            caller: { type: "direct" as const },
          })),
        ],
        usage: script.omitUsage ? null : messageUsage,
      };
      let commit: Promise<void> | undefined;
      const beforeCommit = async () => {
        commit ??= (async () => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          await options.beforeCommit?.({
            session,
            streams,
            frames,
            callId: call.id,
            orgId,
            propertyId,
          });
        })().catch((error: unknown) => {
          callbackError = error;
          throw error;
        });
        await Promise.race([commit, aborted]);
      };
      return {
        async *[Symbol.asyncIterator]() {
          try {
            if (script.firstEventDelayMs)
              await Promise.race([
                new Promise((resolve) => setTimeout(resolve, script.firstEventDelayMs)),
                ...(script.ignoreAbort ? [] : [aborted]),
              ]);
            if (record.aborted && !script.ignoreAbort) return;
            if (!script.omitUsage)
              yield {
                type: "message_start" as const,
                message: { ...message, stop_reason: null, usage: messageUsage },
              };
            if (opening && iteration === 0) await beforeCommit();
            const waitForStreams = script.waitForStreams;
            if (waitForStreams)
              await vi.waitFor(() => expect(streams).toHaveLength(waitForStreams));
            if (script.gate) await Promise.race([script.gate, aborted]);
            if (record.aborted && !script.ignoreAbort) return;
            if (script.fail) {
              script.fail();
              throw new Error("stream failed");
            }
            if (script.text)
              yield {
                type: "content_block_delta" as const,
                index: 0,
                delta: { type: "text_delta" as const, text: script.text },
              };
            for (const [index, tool] of (script.tools ?? []).entries())
              yield {
                type: "content_block_start" as const,
                index,
                content_block: {
                  type: "tool_use" as const,
                  id: `tool-${index}`,
                  name: tool.name,
                  input: {},
                  caller: { type: "direct" as const },
                },
              };
            if (script.waitForAbort) await aborted;
            if (!script.omitUsage)
              yield {
                type: "message_delta" as const,
                delta: {
                  stop_reason: message.stop_reason === "unknown" ? "end_turn" : message.stop_reason,
                  stop_sequence: null,
                  container: null,
                  stop_details: null,
                },
                usage: messageUsage,
              };
          } finally {
            record.done = true;
          }
        },
        async finalMessage() {
          if (opening && iteration === 0) {
            await beforeCommit();
          }
          if (record.aborted) throw new Error("aborted");
          return message;
        },
        abort,
      };
    },
  };
  session = new RetellSession({
    callId: call.id,
    configured: !options.unconfigured,
    identityEpoch: epoch,
    providerCallId: "retell-speculation",
    store,
    log: pino({ level: "info" }, { write: (line: string) => lines.push(JSON.parse(line)) }),
    socket: {
      send: (frame) => {
        frames.push(frame);
      },
      close() {
        socketClosed = true;
      },
    },
    factory: new ClaudeVoiceAgentFactory({ provider, db, callStore: store, model: "test-model" }),
    ...(options.router === "default" ? {} : { openingRouter: options.router ?? false }),
    ...(options.hedge ? { answerHedge: true } : {}),
    ...(options.hedgeLines ? { answerHedgeLines: options.hedgeLines } : {}),
    ...(options.hedgeMs ? { answerHedgeMs: options.hedgeMs } : {}),
    ...(options.responseTimeoutMs ? { responseTimeoutMs: options.responseTimeoutMs } : {}),
    ...(options.firstHoldPhraseMs ? { firstHoldPhraseMs: options.firstHoldPhraseMs } : {}),
    ...(options.destinationAllowed ? { destinationAllowed: options.destinationAllowed } : {}),
  });
  try {
    session.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 1,
        transcript: options.transcript ?? [
          { role: "user", content: "CALLER_PRIVATE I need some help please." },
        ],
      }),
    );
    await options.during?.(session, streams, lines);
    await vi.waitFor(() =>
      expect(
        frames.some((frame) => frame.content_complete === true) || (options.closes && socketClosed),
      ).toBeTruthy(),
    );
    await vi.waitFor(() => expect(streams.every((stream) => stream.done)).toBe(true));
    await options.afterResponse?.({ session, streams, frames, lines });
  } finally {
    session.stop({ reason: "shutdown" });
    await session.drain();
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (callbackError) throw callbackError;
  return {
    streams,
    frames,
    lines,
    finished: lines.filter((line) => line.msg === "speculation finished"),
    spoken: frames
      .filter((frame) => typeof frame.content === "string" && frame.content !== "")
      .map((frame) => frame.content),
    turns: await db.select().from(callTurns).where(eq(callTurns.callId, call.id)),
    switches: await db
      .select()
      .from(callWorkflowSwitches)
      .where(eq(callWorkflowSwitches.callId, call.id)),
    usage: [...usage],
    routerRequests,
    modelRequests: await db
      .select()
      .from(callModelRequests)
      .where(eq(callModelRequests.callId, call.id)),
  };
}

describe("opening router", () => {
  const routerLines = (lines: Record<string, unknown>[]) =>
    lines.filter((line) => line.msg === "opening router finished");
  const acquired = (lines: Record<string, unknown>[]) =>
    lines.filter((line) => line.msg === "model stream acquired");

  it("runs on every configured line by default, and the cell switch turns it off", async () => {
    const byDefault = await run({ router: "default", route: "request_status" });
    expect(byDefault.routerRequests).toHaveLength(1);
    expect(byDefault.switches.map((row) => [row.toWorkflowId, row.selectedBy])).toEqual([
      ["request_status", "router"],
    ]);
    await truncateAll(db);
    const off = await run({ router: false, route: "request_status" });
    expect(off.routerRequests).toEqual([]);
    expect(off.streams.map((stream) => stream.workflow)).toEqual(["None", "report_repair"]);
    expect(off.switches.map((row) => [row.toWorkflowId, row.selectedBy])).toEqual([
      ["report_repair", "model"],
    ]);
    expect(routerLines(off.lines)).toEqual([]);
  });

  it("commits the router's choice without a hold phrase and sends today's post-switch request", async () => {
    const off = await run({});
    await truncateAll(db);
    usage.length = 0;
    let release: () => void = () => undefined;
    const routerGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const on = await run({
      router: true,
      route: "report_repair",
      routerGate,
      opening: {
        tools: [{ name: "select_workflow", input: { workflow_id: "report_repair" } }],
        gate: NEVER,
      },
      during: async (_session, streams) => {
        await vi.waitFor(() => expect(streams).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, 20));
        release();
      },
    });
    expect(off.streams.map((stream) => stream.workflow)).toEqual(["None", "report_repair"]);
    expect(on.streams.map((stream) => stream.workflow)).toEqual(["None", "report_repair"]);
    expect(on.streams[0]?.body).toEqual(off.streams[0]?.body);
    expect(on.streams[0]?.aborted).toBe(true);
    expect(on.streams[1]?.body).toEqual(off.streams[1]?.body);
    expect(on.lines.filter((line) => line.msg === "opening race decided")).toEqual([
      expect.objectContaining({ winner: "router", routerOutcome: "workflow" }),
    ]);
    expect(on.spoken).toEqual(off.spoken);
    expect(on.spoken).toEqual(["ANSWER_report_repair"]);
    expect(on.lines.filter((line) => line.msg === "server phrase sent")).toEqual([]);
    expect(on.switches).toEqual([
      expect.objectContaining({
        fromWorkflowId: null,
        toWorkflowId: "report_repair",
        selectedBy: "router",
      }),
    ]);
    const [sent] = on.routerRequests;
    expect(on.routerRequests).toHaveLength(1);
    expect(sent?.tool_choice).toEqual({ type: "tool", name: "route" });
    expect(sent?.tools?.[0]).toMatchObject({
      name: "route",
      input_schema: {
        properties: {
          workflow: {
            enum: [
              ...(template?.workflows ?? [])
                .filter(
                  (workflow) =>
                    workflow.enabled &&
                    !(workflow.kind === "builtin" && workflow.builtinId === "emergencies"),
                )
                .map((workflow) => workflow.id),
              "none",
            ],
          },
        },
      },
    });
    expect(JSON.stringify(sent?.system)).toContain(
      JSON.stringify(EMERGENCY_DEFINITION).slice(1, -1),
    );
    expect(routerLines(on.lines)).toEqual([
      expect.objectContaining({ outcome: "workflow", workflowId: "report_repair" }),
    ]);
    expect(
      on.lines.find(
        (line) =>
          line.msg === "model physical stream finished" && line.purpose === "opening_router",
      ),
    ).toMatchObject({ inputTokens: 700, outputTokens: 12, usageStatus: "complete" });
    expect(usage.filter((fact) => fact.purpose === "opening_router")).toEqual([
      expect.objectContaining({ model: OPENING_ROUTER_MODEL, input_tokens: 700 }),
    ]);
    const routerRecords = on.lines.filter(
      (line) => line.msg === "opening router finished" || line.purpose === "opening_router",
    );
    expect(JSON.stringify(routerRecords)).not.toMatch(/PRIVATE|help please|route-1|workflow_id/);
  });

  it.each(["none", "error", "timeout"])(
    "falls through to today's path when the router answers %s",
    async (route) => {
      const off = await run({});
      await truncateAll(db);
      const on = await run({
        router: true,
        route,
        during: (_session, _streams, lines) =>
          vi.waitFor(() => expect(routerLines(lines)).toHaveLength(1), { timeout: 3000 }),
      });
      expect(on.routerRequests).toHaveLength(1);
      expect(on.streams.map((stream) => stream.body)).toEqual(
        off.streams.map((stream) => stream.body),
      );
      expect(on.spoken).toEqual(off.spoken);
      expect(on.switches.map((row) => row.selectedBy)).toEqual(["model"]);
      expect(routerLines(on.lines)).toEqual([
        expect.objectContaining({ outcome: route, workflowId: null }),
      ]);
      expect(acquired(on.lines)[0]).toMatchObject({ iteration: 0, result: "adopted" });
      expect(on.lines.filter((line) => line.msg === "opening hold finished")).toEqual([
        expect.objectContaining({ reason: "adopted", streams: 1, discardedInputTokens: 0 }),
      ]);
    },
  );

  it("answers without waiting for a router that has not decided", async () => {
    const off = await run({});
    await truncateAll(db);
    let release: () => void = () => undefined;
    const routerGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const on = await run({ router: true, route: "none", routerGate });
    release();
    expect(on.routerRequests).toHaveLength(1);
    expect(on.streams.map((stream) => stream.body)).toEqual(
      off.streams.map((stream) => stream.body),
    );
    expect(on.spoken).toEqual(off.spoken);
    expect(acquired(on.lines)[0]).toMatchObject({ iteration: 0, result: "adopted" });
    expect(on.lines.filter((line) => line.msg === "opening race decided")).toEqual([
      expect.objectContaining({ winner: "stream", routerOutcome: null }),
    ]);
  });

  it("ignores and records a router commit that arrives after the answer started", async () => {
    const off = await run({});
    await truncateAll(db);
    let release: () => void = () => undefined;
    const routerGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const on = await run({
      router: true,
      route: "request_status",
      routerGate,
      afterResponse: async ({ lines }) => {
        release();
        await vi.waitFor(() => expect(routerLines(lines)).toHaveLength(1));
      },
    });
    expect(on.spoken).toEqual(off.spoken);
    expect(on.switches.map((row) => [row.toWorkflowId, row.selectedBy])).toEqual([
      ["report_repair", "model"],
    ]);
    expect(on.lines.filter((line) => line.msg === "opening router commit ignored")).toEqual([
      expect.objectContaining({ workflowId: "request_status" }),
    ]);
  });

  it("keeps waiting for the router when the held stream fails before any content", async () => {
    let failed: () => void = () => undefined;
    const routerGate = new Promise<void>((resolve) => {
      failed = resolve;
    });
    const on = await run({
      router: true,
      route: "request_status",
      routerGate,
      opening: (iteration) =>
        iteration === 0 ? { fail: () => failed() } : { text: "SECOND_ANSWER" },
    });
    expect(on.lines.filter((line) => line.msg === "opening race decided")).toEqual([
      expect.objectContaining({ winner: "router", routerOutcome: "workflow" }),
    ]);
    expect(on.switches).toEqual([
      expect.objectContaining({ toWorkflowId: "request_status", selectedBy: "router" }),
    ]);
    expect(on.streams.map((stream) => stream.workflow)).toEqual(["None", "request_status"]);
    expect(on.lines.filter((line) => line.msg === "opening router commit ignored")).toEqual([]);
  });

  it("discards a held stream that answers during a commit without speaking, running or recording it", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const commit = store.commitRoutedOpening.bind(store);
    const committing = vi.spyOn(store, "commitRoutedOpening").mockImplementation(async (input) => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
      return commit(input);
    });
    usage.length = 0;
    try {
      const on = await run({
        router: true,
        route: "report_repair",
        opening: {
          text: "HELD_TEXT",
          tools: [{ name: "select_workflow", input: { workflow_id: "request_status" } }],
          gate,
        },
      });
      expect(committing).toHaveBeenCalledTimes(1);
      expect(on.spoken).toEqual(["ANSWER_report_repair"]);
      expect(on.switches.map((row) => [row.toWorkflowId, row.selectedBy])).toEqual([
        ["report_repair", "router"],
      ]);
      expect(JSON.stringify(on.turns)).not.toContain("HELD_TEXT");
      expect(on.lines.filter((line) => line.msg === "opening hold finished")).toEqual([
        expect.objectContaining({ reason: "router_commit", streams: 1, discardedInputTokens: 100 }),
      ]);
      expect(on.usage.filter((fact) => fact.speculative === "discarded")).toEqual([
        expect.objectContaining({ input_tokens: 100 }),
      ]);
    } finally {
      committing.mockRestore();
    }
  });

  it.each([
    ["partial", {}, { input_tokens: 100, output_tokens: 10, cache_write_tokens: 17 }],
    ["absent", { omitUsage: true }, { input_tokens: null, output_tokens: null }],
  ] as const)(
    "records a discarded hold's %s usage without zero-filling it",
    async (status, script, expected) => {
      let release: () => void = () => undefined;
      const routerGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      usage.length = 0;
      const on = await run({
        router: true,
        route: "report_repair",
        routerGate,
        opening: {
          tools: [{ name: "select_workflow", input: { workflow_id: "report_repair" } }],
          gate: NEVER,
          cacheWriteTokens: 17,
          ...script,
        },
        during: async (_session, streams) => {
          await vi.waitFor(() => expect(streams).toHaveLength(1));
          await new Promise((resolve) => setTimeout(resolve, 20));
          release();
        },
      });
      const facts = on.usage.filter((fact) => fact.speculative === "discarded");
      expect(facts).toEqual([expect.objectContaining({ usage_status: status, ...expected })]);
      if (status === "absent") expect(facts[0]).not.toHaveProperty("cache_write_tokens");
      expect(on.lines.filter((line) => line.msg === "opening hold finished")).toEqual([
        expect.objectContaining({
          reason: "router_commit",
          discardedPartialUsage: status === "partial" ? 1 : 0,
          discardedAbsentUsage: status === "absent" ? 1 : 0,
        }),
      ]);
    },
  );

  it("correlates the adopted hold's physical and consumed clocks without content", async () => {
    const on = await run({ router: true, route: "none" });
    const starts = on.lines.filter((line) => line.msg === "model physical stream started");
    expect(new Set(starts.map((line) => line.physicalId)).size).toBe(starts.length);
    for (const start of starts) {
      const records = on.lines.filter((line) => line.physicalId === start.physicalId);
      const first = records.find((line) => line.msg === "model physical first event");
      const finishes = records.filter((line) => line.msg === "model physical stream finished");
      expect(finishes).toHaveLength(1);
      const order = [start, first, finishes[0]].filter((line) => line !== undefined);
      expect(order.map((line) => Number(line.atMs))).toEqual(
        order.map((line) => Number(line.atMs)).sort((a, b) => a - b),
      );
    }
    const claim = on.lines.find((line) => line.msg === "speculation claim");
    const consumed = on.lines.find((line) => line.msg === "speculation first event consumed");
    const held = starts.find((line) => line.physicalId === claim?.physicalId);
    const heldFirst = on.lines.find(
      (line) => line.msg === "model physical first event" && line.physicalId === claim?.physicalId,
    );
    expect(Number(held?.atMs)).toBeLessThanOrEqual(Number(heldFirst?.atMs));
    expect(Number(heldFirst?.atMs)).toBeLessThanOrEqual(Number(consumed?.atMs));
    expect(claim).toMatchObject({ result: "adopted" });
    expect(held).toMatchObject({ speculative: true });
    expect(consumed).toMatchObject({
      physicalId: claim?.physicalId,
      buffered: expect.any(Boolean),
    });
    expect(Number(held?.atMs)).toBeLessThanOrEqual(Number(claim?.startMs));
    expect(Number(claim?.startMs)).toBeLessThanOrEqual(Number(claim?.endMs));
    expect(Number(claim?.endMs)).toBeLessThanOrEqual(Number(consumed?.atMs));
    const records = on.lines.filter((line) =>
      [
        "model physical stream started",
        "model physical first event",
        "model physical stream finished",
        "speculation claim",
        "speculation first event consumed",
        "speculation candidate disposition",
      ].includes(String(line.msg)),
    );
    expect(JSON.stringify(records)).not.toMatch(/PRIVATE|help please|tool_use|workflow_id/);
  });

  it("falls through to today's path when the eligibility read fails", async () => {
    const off = await run({});
    await truncateAll(db);
    const routable = vi
      .spyOn(store, "openingRoutable")
      .mockRejectedValueOnce(new Error("eligibility read failed"));
    try {
      const on = await run({ router: true, route: "report_repair" });
      expect(routable).toHaveBeenCalledTimes(1);
      expect(on.routerRequests).toEqual([]);
      expect(on.streams.map((stream) => stream.body)).toEqual(
        off.streams.map((stream) => stream.body),
      );
      expect(on.spoken).toEqual(off.spoken);
      expect(on.switches.map((row) => row.selectedBy)).toEqual(["model"]);
      expect(routerLines(on.lines)).toEqual([]);
    } finally {
      routable.mockRestore();
    }
  });

  it("leaves a person-in-danger opening to today's emergency path", async () => {
    const transcript = [
      {
        role: "user" as const,
        content: "CALLER_PRIVATE My neighbor fell down the stairs and is not moving.",
      },
    ];
    const opening = {
      tools: [
        {
          name: "escalate_emergency",
          input: { emergency_type: "person_in_danger", callback_number: null },
        },
      ],
    };
    const off = await run({ transcript, opening });
    await truncateAll(db);
    const on = await run({ router: true, route: "none", transcript, opening });
    const [sent] = on.routerRequests;
    expect(on.routerRequests).toHaveLength(1);
    expect(EMERGENCY_DEFINITION).toContain("person_in_danger");
    expect(JSON.stringify(sent?.system)).toContain(
      JSON.stringify(EMERGENCY_DEFINITION).slice(1, -1),
    );
    expect(routerLines(on.lines)).toEqual([
      expect.objectContaining({ outcome: "none", workflowId: null }),
    ]);
    expect(on.streams.map((stream) => stream.body)).toEqual(
      off.streams.map((stream) => stream.body),
    );
    expect(on.spoken).toEqual(off.spoken);
    expect(on.switches).toEqual([]);
    expect(off.switches).toEqual([]);
    expect(acquired(on.lines)[0]).toMatchObject({ iteration: 0, result: "adopted" });
  });

  it("says no time-based phrase once a fallen-through opening starts the emergency tool", async () => {
    const recordEscalation = store.recordEmergencyEscalation.bind(store);
    const escalation = vi
      .spyOn(store, "recordEmergencyEscalation")
      .mockImplementation(async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return recordEscalation(...args);
      });
    try {
      const on = await run({
        router: true,
        route: "none",
        routerGate: new Promise((resolve) => setTimeout(resolve, 20)),
        firstHoldPhraseMs: 60,
        transcript: [
          {
            role: "user",
            content: "CALLER_PRIVATE My neighbor fell down the stairs and is not moving.",
          },
        ],
        opening: {
          tools: [
            {
              name: "escalate_emergency",
              input: {
                summary: "Neighbor fell down the stairs and is not moving",
                emergency_type: "person_in_danger",
                callback_number: null,
              },
            },
          ],
        },
      });
      expect(routerLines(on.lines)).toEqual([
        expect.objectContaining({ outcome: "none", workflowId: null }),
      ]);
      expect(escalation).toHaveBeenCalledOnce();
      expect(on.spoken).toEqual([expect.stringMatching(/^Call nine one one now\./)]);
      expect(on.spoken).not.toContain("One moment. ");
      expect(on.spoken).not.toContain("Still working on that. ");
    } finally {
      escalation.mockRestore();
    }
  });

  it("never routes a turn after the opening", async () => {
    const result = await run({
      router: true,
      route: "none",
      opening: { text: "OPENING_ANSWER" },
      transcript: [{ role: "user", content: "CALLER_PRIVATE What are your office hours?" }],
      prepare: async () => undefined,
      afterResponse: async ({ session, frames, streams }) => {
        for (const responseId of [2, 3]) {
          session.receive(
            JSON.stringify({
              interaction_type: "response_required",
              response_id: responseId,
              transcript: [
                { role: "user", content: "CALLER_PRIVATE What are your office hours?" },
                { role: "agent", content: "OPENING_ANSWER" },
                { role: "user", content: "CALLER_PRIVATE I need a repair." },
              ],
            }),
          );
          await vi.waitFor(() =>
            expect(frames).toContainEqual(
              expect.objectContaining({ response_id: responseId, content_complete: true }),
            ),
          );
          await vi.waitFor(() => expect(streams.every((stream) => stream.done)).toBe(true));
        }
      },
    });
    expect(result.routerRequests).toHaveLength(1);
    expect(routerLines(result.lines)).toHaveLength(1);
  });

  it("does not route an opening re-request after the router committed", async () => {
    const result = await run({
      router: true,
      route: "report_repair",
      opening: (iteration) => (iteration === 0 ? { text: "HELD", gate: NEVER } : { text: "LATER" }),
      post: (workflow, iteration) =>
        iteration === 0 ? { text: `ANSWER_${workflow}`, waitForAbort: true } : { text: "LATER" },
      during: async (session, streams) => {
        await vi.waitFor(() => expect(streams).toHaveLength(2));
        session.receive(
          JSON.stringify({
            interaction_type: "response_required",
            response_id: 2,
            transcript: [{ role: "user", content: "CALLER_PRIVATE I need some help please." }],
          }),
        );
      },
    });
    expect(result.routerRequests).toHaveLength(1);
    expect(result.switches.map((row) => row.selectedBy)).toEqual(["router"]);
  });

  it.each(["emergency_intent", "pending_callback"])(
    "does not route while the call has an %s",
    async (state) => {
      const result = await run({
        router: true,
        route: "report_repair",
        closes: true,
        prepare: async (callId) => {
          if (state === "emergency_intent")
            await db.insert(callEmergencyIntents).values({ callId, emergencyType: "property" });
          else
            await db
              .update(calls)
              .set({ pendingEmergencyCallback: true })
              .where(eq(calls.id, callId));
        },
      });
      expect(result.routerRequests).toEqual([]);
      expect(result.switches).toEqual([]);
    },
  );

  it("lets the answering model correct a wrong choice with a switch", async () => {
    const result = await run({
      router: true,
      route: "request_status",
      opening: { text: "HELD", gate: NEVER },
      post: (workflow, iteration) =>
        workflow === "request_status" && iteration === 0
          ? { tools: [{ name: "select_workflow", input: { workflow_id: "report_repair" } }] }
          : { text: `ANSWER_${workflow}` },
    });
    expect(result.streams.map((stream) => stream.workflow)).toEqual([
      "None",
      "request_status",
      "report_repair",
    ]);
    expect(result.streams[0]?.aborted).toBe(true);
    expect(result.spoken).toEqual(["ANSWER_report_repair"]);
    expect(result.switches).toEqual([
      expect.objectContaining({ toWorkflowId: "request_status", selectedBy: "router" }),
      expect.objectContaining({
        fromWorkflowId: "request_status",
        toWorkflowId: "report_repair",
        selectedBy: "model",
      }),
    ]);
  });
});

describe("listings loaded at workflow entry", () => {
  const ROBERT = [{ role: "user" as const, content: "Hi, what does a two bedroom cost?" }];
  const systemOf = (body: Body) =>
    typeof body.system === "string"
      ? body.system
      : (body.system?.map((block) => block.text).join("\n\n") ?? "");
  const seedListing = async (_callId: string, _orgId: string, propertyId: string) => {
    await db.insert(listings).values({
      propertyId,
      data: {
        label: "Two bedroom, two bath",
        unitId: null,
        bedrooms: 2,
        bathrooms: 2,
        squareFeet: 950,
        rentMin: 1850,
        rentMax: null,
        deposit: 500,
        availableDate: "2026-12-01",
        availableCount: 1,
        leaseLengths: [12],
        special: null,
        status: "available",
        source: "manual",
      },
      confirmedAt: new Date(),
    });
  };
  const answerer =
    (after: Script["tools"] = []) =>
    (_workflow: string, _iteration: number, body: Body): Script => {
      const last = body.messages.at(-1)?.content;
      const toolResult = Array.isArray(last)
        ? last.find((block) => block.type === "tool_result")
        : undefined;
      if (toolResult) return after.length ? {} : { text: "Two bedrooms are $1850 a month." };
      return systemOf(body).includes("<listing_data>")
        ? {
            text: "A two bedroom is $1850 a month, and fees apply on top.",
            ...(after.length ? { tools: after } : {}),
          }
        : {
            tools: [
              {
                name: "search_listings",
                input: { bedrooms: 2, max_rent: null, move_in_date: null },
              },
            ],
          };
    };

  it("answers a two bedroom price question after the router with one answering request that holds the listings", async () => {
    const result = await run({
      router: true,
      route: "availability_answers",
      opening: { text: "HELD", gate: NEVER },
      transcript: ROBERT,
      prepare: seedListing,
      post: answerer(),
    });
    expect(result.routerRequests).toHaveLength(1);
    const answering = result.streams.filter((stream) => stream.workflow !== "None");
    expect(answering).toHaveLength(1);
    const [answer] = answering;
    const system = systemOf(answer?.body as Body);
    expect(system).toContain(
      'The server already ran search_listings for this workflow with <tool_input_json>{"bedrooms":null,"max_rent":null,"move_in_date":null}</tool_input_json>',
    );
    expect(system).toContain('"rentMin":1850');
    expect(system).toContain("Do not call search_listings before you answer.");
    expect(
      answer?.body.messages.some((message) => JSON.stringify(message).includes("tool_use")),
    ).toBe(false);
    expect(result.spoken).toEqual([
      "A two bedroom is one thousand eight hundred fifty dollars a month, and fees apply on top.",
    ]);
    expect(
      result.lines.filter((line) => line.msg === "model call").map((line) => line.entryRead),
    ).toEqual(["search_listings"]);
    expect(
      result.turns
        .filter((turn) => turn.role === "tool")
        .map((turn) => [turn.toolName, turn.toolInput]),
    ).toEqual([["search_listings", { bedrooms: 2, max_rent: null, move_in_date: null }]]);
    const [call] = await db.select().from(calls);
    expect(call?.statedLeasingPreferences).toEqual({ bedrooms: 2 });
  });

  it("records no preferences and runs no search when the caller states none", async () => {
    const result = await run({
      router: true,
      route: "availability_answers",
      opening: { text: "HELD", gate: NEVER },
      transcript: [{ role: "user", content: "Hi, what homes do you have right now?" }],
      prepare: seedListing,
      post: answerer(),
    });
    expect(result.streams.filter((stream) => stream.workflow !== "None")).toHaveLength(1);
    expect(result.turns.filter((turn) => turn.role === "tool")).toEqual([]);
    const [call] = await db.select().from(calls);
    expect(call?.statedLeasingPreferences ?? null).toBeNull();
    expect(await callListingSearches(db, call?.id ?? "")).toEqual([]);
  });

  it("loads no listings and keeps the prompt on a line that does not answer availability", async () => {
    const withoutAvailability = (propertyId: string) =>
      validateLineRevision(
        {
          schemaVersion: 1,
          lineId: "front-desk",
          propertyId,
          revision: 1,
          name: template?.name,
          template: { id: template?.id, version: template?.version },
          workflows: template?.workflows.map((workflow) =>
            workflow.kind === "builtin" && workflow.builtinId === "availability_answers"
              ? { ...workflow, enabled: false }
              : workflow,
          ),
        },
        new Set(),
      );
    const result = await run({
      router: true,
      route: "inquiry",
      opening: { text: "HELD", gate: NEVER },
      transcript: ROBERT,
      prepare: seedListing,
      revision: withoutAvailability,
    });
    const answering = result.streams.filter((stream) => stream.workflow !== "None");
    expect(answering.map((stream) => stream.workflow)).toEqual(["inquiry"]);
    const system = systemOf(answering[0]?.body as Body);
    expect(system).not.toContain("<listing_data>");
    expect(system).not.toContain("search_listings");
    expect(
      answering[0]?.body.tools?.map((tool) => ("name" in tool ? tool.name : null)),
    ).not.toContain("search_listings");
    expect(
      result.lines.filter((line) => line.msg === "model call").map((line) => line.entryRead),
    ).toEqual([null]);
    expect(result.spoken).toEqual(["ANSWER_inquiry"]);
  });

  it("keeps the caller's stated preferences from a search made after the answer, with no further request", async () => {
    const result = await run({
      router: true,
      route: "availability_answers",
      opening: { text: "HELD", gate: NEVER },
      transcript: ROBERT,
      prepare: seedListing,
      post: answerer([
        { name: "search_listings", input: { bedrooms: 2, max_rent: null, move_in_date: null } },
      ]),
    });
    const answering = result.streams.filter((stream) => stream.workflow !== "None");
    expect(answering).toHaveLength(1);
    const firstText = result.frames.findIndex(
      (frame) => typeof frame.content === "string" && frame.content.startsWith("A two bedroom"),
    );
    expect(firstText).toBeGreaterThanOrEqual(0);
    expect(result.spoken).toEqual([
      "A two bedroom is one thousand eight hundred fifty dollars a month, and fees apply on top.",
    ]);
    expect(
      result.turns
        .filter((turn) => turn.role === "tool")
        .map((turn) => [turn.toolName, turn.toolInput]),
    ).toEqual([["search_listings", { bedrooms: 2, max_rent: null, move_in_date: null }]]);
    const [call] = await db.select().from(calls);
    expect(call?.statedLeasingPreferences).toEqual({ bedrooms: 2 });
    expect(await callListingSearches(db, call?.id ?? "")).toEqual([
      expect.objectContaining({ bedrooms: 2, status: "matches" }),
    ]);
  });

  it("still reads the result of a search after the answer when more homes are available than were loaded", async () => {
    const result = await run({
      router: true,
      route: "availability_answers",
      opening: { text: "HELD", gate: NEVER },
      transcript: ROBERT,
      prepare: async (callId, orgId, propertyId) => {
        for (let index = 0; index <= ENTRY_LISTINGS_LOADED; index++)
          await seedListing(callId, orgId, propertyId);
      },
      post: answerer([
        { name: "search_listings", input: { bedrooms: 2, max_rent: null, move_in_date: null } },
      ]),
    });
    const answering = result.streams.filter((stream) => stream.workflow !== "None");
    expect(answering).toHaveLength(2);
    expect(systemOf(answering[0]?.body as Body)).toContain(
      `More homes are available than the ${ENTRY_LISTINGS_LOADED} listings loaded here`,
    );
  });

  const toolTurns = (turns: { role: string; toolName: string | null; toolInput: unknown }[]) =>
    turns.filter((turn) => turn.role === "tool").map((turn) => [turn.toolName, turn.toolInput]);
  const lastIsToolResult = (body: Body) => {
    const last = body.messages.at(-1)?.content;
    return Array.isArray(last) && last.some((block) => block.type === "tool_result");
  };
  const TWO_BEDROOMS = { bedrooms: 2, max_rent: null, move_in_date: null };

  it.each([
    "Let me check on that.",
    "One moment. Let me look that up for you.",
    "Just a moment longer.",
    "One moment while I check that for you.",
    "Let me check on that for you and see what we have.",
    "Is there anything else I can help you with today?",
  ])("goes on to the next request when %j is all that comes before the search", async (hold) => {
    const result = await run({
      router: true,
      route: "availability_answers",
      opening: { text: "HELD", gate: NEVER },
      transcript: ROBERT,
      prepare: seedListing,
      post: (_workflow, _iteration, body) =>
        lastIsToolResult(body)
          ? { text: "A two bedroom is $1850 a month." }
          : { text: hold, tools: [{ name: "search_listings", input: TWO_BEDROOMS }] },
    });
    const answering = result.streams.filter((stream) => stream.workflow !== "None");
    expect(answering).toHaveLength(2);
    expect(result.spoken.at(-1)).toContain(
      "A two bedroom is one thousand eight hundred fifty dollars a month.",
    );
  });

  it("records what the caller said when the search after the answer fails, and says nothing more", async () => {
    const result = await run({
      router: true,
      route: "availability_answers",
      opening: { text: "HELD", gate: NEVER },
      transcript: ROBERT,
      prepare: seedListing,
      post: () => ({
        text: "A two bedroom is $1850 a month, and fees apply on top.",
        tools: [
          {
            name: "search_listings",
            input: { bedrooms: 2, max_rent: null, move_in_date: "next spring" },
          },
        ],
      }),
    });
    expect(result.streams.filter((stream) => stream.workflow !== "None")).toHaveLength(1);
    expect(result.spoken).toEqual([
      "A two bedroom is one thousand eight hundred fifty dollars a month, and fees apply on top.",
    ]);
    const tools = result.turns.filter((turn) => turn.role === "tool");
    expect(tools.map((turn) => turn.toolName)).toEqual(["search_listings", "search_listings"]);
    expect(tools[1]?.toolInput).toEqual(TWO_BEDROOMS);
    const [call] = await db.select().from(calls);
    expect(call?.statedLeasingPreferences).toEqual({ bedrooms: 2 });
  });

  it("records what the caller said when the search fails after a hold and a later request answers", async () => {
    const result = await run({
      router: true,
      route: "availability_answers",
      opening: { text: "HELD", gate: NEVER },
      transcript: ROBERT,
      prepare: seedListing,
      post: (_workflow, _iteration, body) =>
        lastIsToolResult(body)
          ? { text: "A two bedroom is $1850 a month." }
          : {
              text: "Let me check on that.",
              tools: [
                {
                  name: "search_listings",
                  input: { bedrooms: 2, max_rent: null, move_in_date: "next spring" },
                },
              ],
            },
    });
    expect(result.streams.filter((stream) => stream.workflow !== "None")).toHaveLength(2);
    const tools = result.turns.filter((turn) => turn.role === "tool");
    expect(tools.map((turn) => [turn.toolName, turn.toolInput])).toEqual([
      ["search_listings", { bedrooms: 2, max_rent: null, move_in_date: "next spring" }],
      ["search_listings", TWO_BEDROOMS],
    ]);
    const [call] = await db.select().from(calls);
    expect(call?.statedLeasingPreferences).toEqual({ bedrooms: 2 });
  });

  it("runs no server search when the model's own search succeeded earlier in the turn", async () => {
    const result = await run({
      router: true,
      route: "availability_answers",
      opening: { text: "HELD", gate: NEVER },
      transcript: ROBERT,
      prepare: seedListing,
      post: (_workflow, _iteration, body) =>
        lastIsToolResult(body)
          ? { text: "A two bedroom is $1850 a month." }
          : {
              text: "Let me check on that.",
              tools: [{ name: "search_listings", input: TWO_BEDROOMS }],
            },
    });
    expect(toolTurns(result.turns)).toEqual([["search_listings", TWO_BEDROOMS]]);
  });

  it("lets the server search fill only what is still empty for the call", async () => {
    const result = await run({
      router: true,
      route: "availability_answers",
      opening: { text: "HELD", gate: NEVER },
      transcript: [{ role: "user", content: "Hi, what does a two bedroom under $2,000 cost?" }],
      prepare: async (callId, orgId, propertyId) => {
        await seedListing(callId, orgId, propertyId);
        await db
          .update(calls)
          .set({ statedLeasingPreferences: { bedrooms: 3 } })
          .where(eq(calls.id, callId));
      },
      post: () => ({ text: "A two bedroom is $1850 a month, and fees apply on top." }),
    });
    expect(toolTurns(result.turns)).toEqual([
      ["search_listings", { bedrooms: null, max_rent: 2000, move_in_date: null }],
    ]);
    const [call] = await db.select().from(calls);
    expect(call?.statedLeasingPreferences).toEqual({ bedrooms: 3, budget: 2000 });
  });

  it("runs no server search when everything the caller said is already recorded", async () => {
    const result = await run({
      router: true,
      route: "availability_answers",
      opening: { text: "HELD", gate: NEVER },
      transcript: ROBERT,
      prepare: async (callId, orgId, propertyId) => {
        await seedListing(callId, orgId, propertyId);
        await db
          .update(calls)
          .set({ statedLeasingPreferences: { bedrooms: 1 } })
          .where(eq(calls.id, callId));
      },
      post: () => ({ text: "A two bedroom is $1850 a month, and fees apply on top." }),
    });
    expect(toolTurns(result.turns)).toEqual([]);
    const [call] = await db.select().from(calls);
    expect(call?.statedLeasingPreferences).toEqual({ bedrooms: 1 });
  });

  it("records nothing from a bedroom count the caller does not want", async () => {
    const result = await run({
      router: true,
      route: "availability_answers",
      opening: { text: "HELD", gate: NEVER },
      transcript: [
        { role: "user", content: "My current place is a two bedroom. What do you have?" },
      ],
      prepare: seedListing,
      post: () => ({ text: "We have a two bedroom at $1850 a month." }),
    });
    expect(toolTurns(result.turns)).toEqual([]);
    const [call] = await db.select().from(calls);
    expect(call?.statedLeasingPreferences ?? null).toBeNull();
  });

  it("sends the request without the listings when the entry read fails, and the search still works", async () => {
    const spec = WORKFLOW_ENTRY_READS.availability_answers;
    if (!spec) throw new Error("missing entry read");
    const read = vi.spyOn(spec, "read").mockRejectedValue(new Error("listings unavailable"));
    try {
      const result = await run({
        router: true,
        route: "availability_answers",
        opening: { text: "HELD", gate: NEVER },
        transcript: ROBERT,
        prepare: seedListing,
        post: answerer(),
      });
      expect(read).toHaveBeenCalled();
      const answering = result.streams.filter((stream) => stream.workflow !== "None");
      expect(answering).toHaveLength(2);
      for (const stream of answering) {
        expect(systemOf(stream.body)).not.toContain("The server already ran search_listings");
        expect(JSON.stringify(stream.body.messages)).not.toContain(
          "The server already ran search_listings",
        );
      }
      expect(
        result.lines.filter((line) => line.msg === "model call").map((line) => line.entryRead),
      ).toEqual([null, null]);
      expect(result.lines.some((line) => line.msg === "workflow entry read failed")).toBe(true);
      expect(toolTurns(result.turns)).toEqual([["search_listings", TWO_BEDROOMS]]);
      expect(result.spoken.at(-1)).toBe(
        "Two bedrooms are one thousand eight hundred fifty dollars a month.",
      );
    } finally {
      read.mockRestore();
    }
  });
});

describe("stored model requests", () => {
  it("stores the duration of a tool call beside the request that asked for it", async () => {
    const result = await run({
      opening: { tools: [{ name: "select_workflow", input: { workflow_id: "speak_to_office" } }] },
      post: (workflow, iteration) =>
        workflow === "speak_to_office" && iteration === 0
          ? { tools: [{ name: "transfer_department", input: {} }] }
          : { text: "I cannot connect you right now. I can take a message for the office." },
      destinationAllowed: async () => true,
      revision: (propertyId) =>
        validateLineRevision(
          {
            schemaVersion: 1,
            lineId: "front-desk",
            propertyId,
            revision: 1,
            name: "Front desk",
            workflows: [
              {
                id: "speak_to_office",
                kind: "custom",
                enabled: true,
                name: "Speak to the office",
                appliesWhen: "The caller asks to speak to the office",
                collectionIds: [],
                details: [],
                identification: "not_needed",
                outcome: "transfer",
                departmentId: "leasing",
              },
              ...(template?.workflows ?? []),
            ],
            routing: {
              departments: [
                {
                  id: "leasing",
                  label: "Leasing office",
                  number: getExampleNumber("US", examples)?.number,
                },
              ],
            },
          },
          new Set(),
        ),
    });
    const tools = result.turns.filter((turn) => turn.role === "tool");
    expect(tools.map((turn) => turn.toolName)).toContain("transfer_department");
    for (const turn of tools) expect(turn.durationMs).toEqual(expect.any(Number));
    expect(
      result.modelRequests
        .filter((row) => row.workflowId === "speak_to_office")
        .map((row) => [row.iteration, row.stopReason, row.outcome])
        .sort(),
    ).toEqual([
      [0, "tool_use", "ok"],
      [1, "end_turn", "ok"],
    ]);
  });

  it("ties the router's request and the held opening stream it beat to one race", async () => {
    let release: () => void = () => undefined;
    const routerGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const result = await run({
      router: true,
      route: "report_repair",
      routerGate,
      opening: {
        tools: [{ name: "select_workflow", input: { workflow_id: "report_repair" } }],
        gate: NEVER,
      },
      during: async (_session, streams) => {
        await vi.waitFor(() => expect(streams).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, 20));
        release();
      },
    });
    const router = result.modelRequests.find((row) => row.purpose === "opening_router");
    expect(router).toMatchObject({
      model: OPENING_ROUTER_MODEL,
      used: true,
      outcome: "ok",
      inputTokens: 700,
      outputTokens: 12,
    });
    expect(router?.raceId).toEqual(expect.any(String));
    expect(
      result.modelRequests
        .filter((row) => row.raceId === router?.raceId && row !== router)
        .map((row) => [row.purpose, row.workflowId, row.used, row.outcome]),
    ).toEqual([["speculative", null, false, "discarded"]]);
    expect(
      result.modelRequests
        .filter((row) => row.raceId === null)
        .map((row) => [row.purpose, row.workflowId, row.used, row.outcome]),
    ).toEqual([["answer", "report_repair", true, "ok"]]);
  });

  it("stores an answer the caller talked over once, as aborted with the characters it had spoken", async () => {
    const result = await run({
      opening: (iteration) =>
        iteration === 0
          ? { text: "PARTIAL_PRIVATE", waitForAbort: true }
          : { text: "SECOND_ANSWER" },
      during: async (session, streams) => {
        await vi.waitFor(() => expect(streams).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, 30));
        session.receive(
          JSON.stringify({
            interaction_type: "response_required",
            response_id: 2,
            transcript: [
              { role: "user", content: "CALLER_PRIVATE I need some help please." },
              { role: "agent", content: "PARTIAL_PRIVATE" },
              { role: "user", content: "CALLER_PRIVATE Actually, wait." },
            ],
          }),
        );
      },
    });
    expect(
      result.modelRequests
        .map((row) => [row.responseId, row.used, row.outcome, row.spokenChars])
        .sort(),
    ).toEqual([
      [1, true, "aborted", "PARTIAL_PRIVATE".length],
      [2, true, "ok", null],
    ]);
    expect(JSON.stringify(result.modelRequests)).not.toMatch(/PRIVATE|SECOND_ANSWER/);
  });

  it("stores an answer cut off by the caller hanging up once, as aborted, when the session closes", async () => {
    const result = await run({
      opening: { text: "PARTIAL_PRIVATE", waitForAbort: true },
      closes: true,
      during: async (session, streams) => {
        await vi.waitFor(() => expect(streams).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, 30));
        session.stop({ reason: "shutdown" });
      },
    });
    expect(result.modelRequests).toEqual([
      expect.objectContaining({
        responseId: 1,
        purpose: "answer",
        used: true,
        outcome: "aborted",
        spokenChars: "PARTIAL_PRIVATE".length,
      }),
    ]);
  });

  it("keeps a router that answered before the held stream started in the opening race, unused", async () => {
    const result = await run({ router: true, route: "none" });
    const router = result.modelRequests.find((row) => row.purpose === "opening_router");
    expect(router).toMatchObject({ used: false, outcome: "discarded" });
    expect(router?.raceId).toEqual(expect.any(String));
    expect(
      result.modelRequests
        .filter((row) => row.raceId === router?.raceId && row !== router)
        .map((row) => [row.purpose, row.used, row.outcome]),
    ).toEqual([["speculative", true, "ok"]]);
  });
});

describe("hedged answering request", () => {
  const LINES = new Set(["front-desk"]);
  const answers = (result: Awaited<ReturnType<typeof run>>) =>
    result.modelRequests.filter((row) => row.purpose === "answer");

  it("answers from a second request when the first event is late, and stores both as one race", async () => {
    const result = await run({
      hedgeLines: LINES,
      hedgeMs: 60,
      opening: (iteration) =>
        iteration === 0
          ? {
              text: "LATE_ANSWER",
              tools: [{ name: "end_call", input: { reason: "resolved" } }],
              firstEventDelayMs: 5000,
            }
          : { text: "HEDGE_ANSWER" },
    });
    expect(result.spoken).toEqual(["HEDGE_ANSWER"]);
    expect(result.streams).toHaveLength(2);
    expect(result.streams[0]?.aborted).toBe(true);
    expect(result.streams[1]?.body).toEqual(result.streams[0]?.body);
    const rows = answers(result);
    expect(rows).toHaveLength(2);
    const [late, hedge] = [...rows].sort((a, b) => a.startMs - b.startMs);
    expect(late?.raceId).toEqual(expect.any(String));
    expect(hedge?.raceId).toBe(late?.raceId);
    expect(late).toMatchObject({
      used: false,
      outcome: "discarded",
      firstEventMs: null,
      inputTokens: null,
      outputTokens: null,
    });
    expect(hedge).toMatchObject({ used: true, outcome: "ok", inputTokens: 100, outputTokens: 10 });
    expect(result.turns.filter((turn) => turn.role === "tool")).toEqual([]);
    expect(JSON.stringify(result.turns)).not.toContain("LATE_ANSWER");
  });

  it("never speaks, runs or stores a late request whose events arrive after it lost", async () => {
    const result = await run({
      hedgeLines: LINES,
      hedgeMs: 60,
      opening: (iteration) =>
        iteration === 0
          ? {
              text: "LATE_ANSWER",
              tools: [{ name: "end_call", input: { reason: "resolved" } }],
              firstEventDelayMs: 120,
              ignoreAbort: true,
            }
          : { text: "HEDGE_ANSWER", gate: new Promise((resolve) => setTimeout(resolve, 200)) },
    });
    expect(result.spoken).toEqual(["HEDGE_ANSWER"]);
    expect(result.streams[0]?.aborted).toBe(true);
    const [late, hedge] = [...answers(result)].sort((a, b) => a.startMs - b.startMs);
    expect(late).toMatchObject({ used: false, outcome: "discarded" });
    expect(hedge).toMatchObject({ used: true, outcome: "ok", raceId: late?.raceId });
    expect(result.turns.filter((turn) => turn.role === "tool")).toEqual([]);
    expect(JSON.stringify(result.turns)).not.toContain("LATE_ANSWER");
  });

  it("keeps the first request when its first event beats the second, and discards the second", async () => {
    const result = await run({
      hedgeLines: LINES,
      hedgeMs: 60,
      opening: (iteration) =>
        iteration === 0
          ? { text: "FIRST_ANSWER", firstEventDelayMs: 90 }
          : { text: "HEDGE_ANSWER", firstEventDelayMs: 5000 },
    });
    expect(result.spoken).toEqual(["FIRST_ANSWER"]);
    expect(result.streams).toHaveLength(2);
    expect(result.streams[1]?.aborted).toBe(true);
    const [first, hedge] = [...answers(result)].sort((a, b) => a.startMs - b.startMs);
    expect(first).toMatchObject({ used: true, outcome: "ok" });
    expect(hedge).toMatchObject({ used: false, outcome: "discarded", raceId: first?.raceId });
    expect(first?.raceId).toEqual(expect.any(String));
  });

  it("starts no second request for an answer that is already streaming, however slow", async () => {
    const result = await run({
      hedgeLines: LINES,
      hedgeMs: 60,
      opening: { text: "SLOW_ANSWER", gate: new Promise((resolve) => setTimeout(resolve, 300)) },
    });
    expect(result.spoken).toEqual(["SLOW_ANSWER"]);
    expect(result.streams).toHaveLength(1);
    expect(answers(result)).toEqual([
      expect.objectContaining({ raceId: null, used: true, outcome: "ok" }),
    ]);
  });

  it("hedges the first answer after a workflow switch, whose prompt is not cached yet", async () => {
    const result = await run({
      hedgeLines: LINES,
      hedgeMs: 60,
      post: (_workflow, iteration) =>
        iteration === 0
          ? { text: "LATE_ANSWER", firstEventDelayMs: 5000, cacheWriteTokens: 5000 }
          : { text: "HEDGE_ANSWER" },
    });
    expect(result.spoken).toEqual(["HEDGE_ANSWER"]);
    expect(result.streams.map((stream) => [stream.workflow, stream.aborted])).toEqual([
      ["None", false],
      ["report_repair", true],
      ["report_repair", false],
    ]);
    expect(result.streams[2]?.body).toEqual(result.streams[1]?.body);
    const [late, hedge] = answers(result)
      .filter((row) => row.workflowId === "report_repair")
      .sort((a, b) => a.startMs - b.startMs);
    expect(late).toMatchObject({ used: false, outcome: "discarded" });
    expect(hedge).toMatchObject({ used: true, outcome: "ok", raceId: late?.raceId });
    expect(late?.raceId).toEqual(expect.any(String));
  });

  it.each([
    ["a line no setting names", false],
    ["a call with no configured line", true],
  ])("hedges %s when the cell setting is on", async (_name, unconfigured) => {
    const result = await run({
      hedge: true,
      hedgeMs: 60,
      unconfigured,
      opening: (iteration) =>
        iteration === 0
          ? { text: "LATE_ANSWER", firstEventDelayMs: 5000 }
          : { text: "HEDGE_ANSWER" },
    });
    expect(result.spoken).toEqual(["HEDGE_ANSWER"]);
    expect(result.streams).toHaveLength(2);
    expect(result.streams[0]?.aborted).toBe(true);
    const [first, second] = [...answers(result)].sort((a, b) => a.startMs - b.startMs);
    expect(first).toMatchObject({ used: false, outcome: "discarded" });
    expect(second).toMatchObject({ used: true, outcome: "ok", raceId: first?.raceId });
  });

  it.each([
    ["a line no setting names", false],
    ["a call with no configured line", true],
  ])("does not hedge %s when the cell setting is off", async (_name, unconfigured) => {
    const result = await run({
      hedgeMs: 60,
      unconfigured,
      opening: { text: "LATE_ANSWER", firstEventDelayMs: 300 },
    });
    expect(result.spoken).toEqual(["LATE_ANSWER"]);
    expect(result.streams).toHaveLength(1);
    expect(answers(result)).toEqual([
      expect.objectContaining({ raceId: null, used: true, outcome: "ok" }),
    ]);
  });

  it("starts no second request on a line the setting does not name", async () => {
    const result = await run({
      hedgeLines: new Set(["another-line"]),
      hedgeMs: 60,
      opening: { text: "LATE_ANSWER", firstEventDelayMs: 300 },
    });
    expect(result.spoken).toEqual(["LATE_ANSWER"]);
    expect(result.streams).toHaveLength(1);
    expect(answers(result)).toEqual([
      expect.objectContaining({ raceId: null, used: true, outcome: "ok" }),
    ]);
  });
});
