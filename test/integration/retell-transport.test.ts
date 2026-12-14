import { createHmac, randomUUID } from "node:crypto";
import { type AddressInfo, connect, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type Anthropic from "@anthropic-ai/sdk";
import { serve, type WebSocketServerLike } from "@hono/node-server";
import { eq, sql } from "drizzle-orm";
import { getExampleNumber } from "libphonenumber-js/max";
import examples from "libphonenumber-js/mobile/examples";
import pino from "pino";
import { Retell } from "retell-sdk";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { OPENING_ROUTER_MODEL } from "../../src/agent/opening-router.js";
import {
  EMERGENCY_ACKNOWLEDGEMENT,
  FIRE_SAFETY_NOTICE,
  FIRST_HOLD_PHRASE_MS,
  SECOND_HOLD_PHRASE_MS,
} from "../../src/agent/speech.js";
import type { AgentEvent, CallContext, VoiceAgentFactory } from "../../src/agent/types.js";
import { ClaudeVoiceAgentFactory } from "../../src/agent/voice-agent.js";
import { CallStore } from "../../src/calls/store.js";
import {
  cutRetellHistory,
  dbHistoryBoundary,
  parseHistoryBoundary,
  retellBoundaryMatches,
  retellHistoryBoundary,
} from "../../src/channels/history-boundary.js";
import { ConversationHub } from "../../src/channels/hub.js";
import { TextConversationService } from "../../src/channels/service.js";
import { loadConfig } from "../../src/config.js";
import {
  callInitializations,
  callLeases,
  calls,
  callWorkflows,
  documents,
  officeMessages,
  organizations,
  properties,
  residents,
  triages,
  units,
  webhookDeliveries,
  webhookEndpoints,
  workOrders,
} from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createDocument } from "../../src/documents/ingest.js";
import { createApp } from "../../src/http/app.js";
import * as recognition from "../../src/integrations/pms/recognition.js";
import { LINE_TEMPLATES, resolveLineSnapshot } from "../../src/lines/config.js";
import { transitionWorkflow } from "../../src/lines/workflow-state.js";
import { createMetrics } from "../../src/metrics.js";
import * as controlPlaneBridge from "../../src/operations/control-plane-bridge.js";
import { createRetellAdapter } from "../../src/retell/adapter.js";
import type { RetellCall } from "../../src/retell/client.js";
import { type CallLeases, SqliteCallLeases } from "../../src/retell/lease.js";
import type { GatewayTokenManager } from "../../src/retell/token-manager.js";
import { getCallDetail } from "../../src/storage/calls.js";
import { createTelephonyAdapters } from "../../src/telephony/index.js";
import { processTriageForCall } from "../../src/triage/worker.js";
import { callerWordsIn, withoutCallerWords } from "../fixtures/caller-words.js";
import { legacyInquiryWorkflows } from "../fixtures/legacy-inquiry.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const secret = "test_socket_secret_012345678901234567890123";
const apiKey = "test_webhook_key";
const remoteCall: RetellCall = {
  call_id: "call_test",
  agent_id: "agent_test",
  call_type: "phone_call",
  direction: "inbound",
  from_number: "+15551234567",
  to_number: "+15550002000",
  call_status: "ongoing",
  start_timestamp: Date.now(),
};
const cleanup: (() => Promise<void>)[] = [];
beforeEach(() => truncateAll(db));
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
afterAll(() => sqlite.close());

async function eventually(check: () => boolean | Promise<boolean>, attempts = 150): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    if (await check()) return;
    await sleep(10);
  }
  throw new Error("Condition did not become true");
}

function sessionStops(logs: readonly string[]): Record<string, unknown>[] {
  return logs
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.msg === "Retell session stopped");
}

async function localCallId(store: CallStore): Promise<string> {
  const call = await store.findByProviderId("retell", remoteCall.call_id);
  if (!call) throw new Error("missing call");
  return call.id;
}

async function fixture(
  options: {
    respond?: (text: string, signal: AbortSignal) => AsyncIterable<AgentEvent>;
    transfer?: string;
    responseTimeoutMs?: number;
    idleTimeoutMs?: number;
    firstHoldPhraseMs?: number;
    secondHoldPhraseMs?: number;
    anthropic?: Anthropic;
    line?: (propertyId: string) => unknown;
    previousSecret?: string;
    suspended?: boolean;
    leases?: CallLeases;
    interruptionSensitivity?: string;
  } = {},
) {
  const org = await seedOrg(db);
  let remote = { ...remoteCall };
  const contexts: CallContext[] = [];
  const prompts: string[] = [];
  const logs: string[] = [];
  const acknowledgements: string[] = [];
  const factory: VoiceAgentFactory = {
    create(ctx) {
      contexts.push(ctx);
      return {
        respond(text, { signal }) {
          prompts.push(text);
          if (options.respond) return options.respond(text, signal);
          return (async function* () {
            yield { type: "text" as const, delta: "How can I help?" };
          })();
        },
        interrupted: vi.fn(),
        noteDtmf: vi.fn(),
        acknowledged: (text: string) => {
          acknowledgements.push(text);
        },
      };
    },
  };
  const deps: Deps = {
    config: loadConfig({
      NODE_ENV: "test",
      PUBLIC_BASE_URL: "https://app.example",
      TANGERINE_DB_PATH: TEST_DATABASE_PATH,
      ANTHROPIC_API_KEY: "test",
      TELEPHONY_PROVIDER: "retell",
      RETELL_API_KEY: apiKey,
      INTERNAL_API_TOKEN: "internal-token-0123456789",
      ...(options.suspended ? { SERVICE_STATE: "suspended" } : {}),
      ...(options.interruptionSensitivity === undefined
        ? {}
        : { RETELL_INTERRUPTION_SENSITIVITY: options.interruptionSensitivity }),
      RETELL_WEBSOCKET_SECRET: secret,
      ...(options.previousSecret === undefined
        ? {}
        : { RETELL_WEBSOCKET_PREVIOUS_SECRET: options.previousSecret }),
      RETELL_BINDINGS: JSON.stringify([
        {
          agentId: remote.agent_id,
          phoneNumber: remote.to_number,
          propertyId: org.propertyId,
          ...(options.line ? { line: options.line(org.propertyId) } : {}),
          ...(options.transfer ? { emergencyTransferNumber: options.transfer } : {}),
        },
      ]),
    }),
    log: pino(
      { level: "info" },
      {
        write: (line) => {
          logs.push(line);
        },
      },
    ),
    db,
    metrics: createMetrics(),
    telemetry: null,
    anthropic: {} as Anthropic,
    twilio: null,
    callStore: new CallStore(db),
    voiceAgentFactory: factory,
    triage: { run: vi.fn() },
    pmsRegistry: new Map(),
    liveCallSessions: () => adapter.liveSessions(),
  };
  if (options.anthropic)
    deps.voiceAgentFactory = new ClaudeVoiceAgentFactory({
      anthropic: options.anthropic,
      db,
      callStore: deps.callStore,
      model: "fake-model",
    });
  const api = { getCall: vi.fn(async () => ({ ...remote })) };
  const adapter = createRetellAdapter(deps, {
    api,
    leases: options.leases ?? new SqliteCallLeases(db),
    ...(options.responseTimeoutMs ? { responseTimeoutMs: options.responseTimeoutMs } : {}),
    ...(options.idleTimeoutMs ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
    ...(options.firstHoldPhraseMs ? { firstHoldPhraseMs: options.firstHoldPhraseMs } : {}),
    ...(options.secondHoldPhraseMs ? { secondHoldPhraseMs: options.secondHoldPhraseMs } : {}),
  });
  const app = createApp(deps);
  adapter.mount(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1_048_576 });
  const server = serve({
    fetch: app.fetch,
    port: 0,
    websocket: { server: wss as WebSocketServerLike },
  });
  if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanup.push(async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    await adapter.drain();
    await closed;
  });
  async function connect(socketSecret = secret, id = remote.call_id) {
    const ws = new WebSocket(`${baseUrl.replace("http", "ws")}/retell/llm/${socketSecret}/${id}`);
    const frames: Record<string, unknown>[] = [];
    ws.on("message", (data) => frames.push(JSON.parse(String(data))));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
      ws.once("unexpected-response", (_req, response) => {
        response.resume();
        ws.terminate();
        reject(new Error(`HTTP ${response.statusCode}`));
      });
    });
    await eventually(() => frames.length >= 2);
    return {
      ws,
      frames,
      send: (data: unknown) => ws.send(JSON.stringify(data)),
      final: async (id: number) => {
        await eventually(() =>
          frames.some((f) => f.response_id === id && f.content_complete === true),
        );
        return frames.findLast((f) => f.response_id === id && f.content_complete === true);
      },
    };
  }
  async function webhook(
    event: string,
    opts: { timestamp?: number; key?: string; body?: string } = {},
  ) {
    const body =
      opts.body ??
      JSON.stringify({
        event,
        call: {
          call_id: remote.call_id,
          metadata: { propertyId: "spoofed" },
          to_number: "+19999999999",
        },
      });
    const timestamp = opts.timestamp ?? Date.now();
    const signature = `v=${timestamp},d=${createHmac("sha256", opts.key ?? apiKey)
      .update(body)
      .update(String(timestamp))
      .digest("hex")}`;
    return fetch(`${baseUrl}/retell/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-retell-signature": signature },
      body,
    });
  }
  return {
    ...org,
    deps,
    adapter,
    api,
    contexts,
    prompts,
    logs,
    acknowledgements,
    connect,
    webhook,
    baseUrl,
    setRemote: (patch: Partial<RetellCall>) => {
      remote = { ...remote, ...patch };
    },
  };
}

describe("provider adapter contract", () => {
  it("selects only enabled providers, mounts distinct endpoints and exposes explicit capabilities", async () => {
    const f = await fixture();
    expect(createTelephonyAdapters(f.deps, db, null).map((a) => a.provider)).toEqual(["retell"]);
    const both = createTelephonyAdapters(
      {
        ...f.deps,
        config: {
          ...f.deps.config,
          TELEPHONY_PROVIDER: "both",
          TWILIO_AUTH_TOKEN: "test",
          TWILIO_ACCOUNT_SID: "ACtest",
        },
      },
      db,
      null,
    );
    expect(both.map((a) => a.provider)).toEqual(["twilio", "retell"]);
    expect(both.map((a) => a.capabilities)).toEqual([
      { transfer: "twiml-dial", recording: "application-controlled" },
      { transfer: "retell-cold-transfer", recording: "provider-managed" },
    ]);
    for (const adapter of both) {
      const app = createApp(f.deps);
      adapter.mount(app);
      expect(
        (
          await app.request(adapter.provider === "twilio" ? "/twilio/voice" : "/retell/webhook", {
            method: "POST",
          })
        ).status,
      ).toBe(adapter.provider === "twilio" ? 403 : 401);
      await adapter.run(AbortSignal.abort());
      await adapter.drain();
    }
    expect((await fetch(`${f.baseUrl}/twilio/voice`, { method: "POST" })).status).toBe(404);
  });
});

describe("gateway token wiring", () => {
  it("installs the token manager's refresh on a refused read and reads its newest token on every request", async () => {
    const f = await fixture();
    let token = "gateway-boot";
    const refreshNow = vi.fn(async () => {
      token = "gateway-fresh";
    });
    const gatewayTokens = {
      getToken: () => token,
      refreshNow,
      stop: vi.fn(),
    } as unknown as GatewayTokenManager;
    const bearers: (string | null)[] = [];
    vi.stubGlobal("fetch", async (_input: string, init?: RequestInit) => {
      const bearer = new Headers(init?.headers).get("authorization");
      bearers.push(bearer);
      return bearer === "Bearer gateway-boot"
        ? new Response("", { status: 401 })
        : Response.json({ ...remoteCall });
    });
    const [adapter] = createTelephonyAdapters(
      {
        ...f.deps,
        config: {
          ...f.deps.config,
          RETELL_AUTH_MODE: "gateway",
          RETELL_GATEWAY_TOKEN: "gateway-boot",
        },
      },
      db,
      gatewayTokens,
    );
    vi.unstubAllGlobals();
    if (!adapter) throw new Error("no adapter");
    const app = createApp(f.deps);
    adapter.mount(app);
    const body = JSON.stringify({ event: "call_started", call: { call_id: remoteCall.call_id } });
    const timestamp = Date.now();
    const signature = `v=${timestamp},d=${createHmac("sha256", apiKey)
      .update(body)
      .update(String(timestamp))
      .digest("hex")}`;
    await app.request("/retell/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "x-retell-signature": signature },
      body,
    });
    expect(refreshNow).toHaveBeenCalledTimes(1);
    expect(bearers).toEqual(["Bearer gateway-boot", "Bearer gateway-fresh"]);
    await adapter.run(AbortSignal.abort());
    await adapter.drain();
  });
});

describe("Retell real HTTP and WebSocket transport", () => {
  it("uses a callback number in the transcript that hit a stale sync", async () => {
    const requests: Anthropic.MessageStreamParams[] = [];
    const anthropic = {
      messages: {
        stream(params: Anthropic.MessageStreamParams) {
          requests.push(params);
          return {
            async *[Symbol.asyncIterator]() {},
            async finalMessage() {
              return {
                stop_reason: "tool_use",
                content: [
                  {
                    type: "tool_use",
                    id: "callback",
                    name: "escalate_emergency",
                    input: {
                      summary: "Property emergency already logged",
                      category: null,
                      emergency_type: "property",
                      callback_number: "+15555550124",
                      caller_name: null,
                      caller_unit: null,
                    },
                    caller: { type: "direct" },
                  },
                ],
              };
            },
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const f = await fixture({
      anthropic,
      line: (propertyId) => ({
        ...resolveLineSnapshot(undefined, propertyId).revision,
        lineId: "configured",
        revision: 2,
      }),
    });
    const s = await f.connect();
    const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!call) throw new Error("Missing call");
    await db
      .update(calls)
      .set({
        identityEpoch: randomUUID(),
        historyBoundary: JSON.stringify(retellHistoryBoundary([], [])),
        handoffReason: "emergency",
        handoffData: { emergencyType: "property", callbackNumber: null },
      })
      .where(eq(calls.id, call.id));
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "+15555550124" }],
    });
    await s.final(1);
    expect(JSON.stringify(requests[0])).toContain("+15555550124");
    expect(JSON.stringify(requests[0])).toContain("property emergency has already been logged");
    expect((await f.deps.callStore.findById(call.id))?.handoffData).toMatchObject({
      callbackNumber: "+15555550124",
    });
    expect(
      s.frames.filter((frame) => frame.response_id === 1 && frame.content_complete === true),
    ).toHaveLength(1);
  });
  it("fails closed on an external epoch change without a persisted emergency", async () => {
    const f = await fixture({
      line: (propertyId) => ({
        ...resolveLineSnapshot(undefined, propertyId).revision,
        lineId: "configured",
        revision: 2,
      }),
    });
    const s = await f.connect();
    const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!call) throw new Error("Missing call");
    await db
      .update(calls)
      .set({
        identityEpoch: randomUUID(),
        historyBoundary: JSON.stringify(retellHistoryBoundary([], [])),
      })
      .where(eq(calls.id, call.id));
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "Hello" }],
    });
    await eventually(() => s.ws.readyState !== WebSocket.OPEN);
    expect(s.frames.some((frame) => frame.response_id === 1)).toBe(false);
    expect(f.contexts).toHaveLength(0);
  });
  it("does not recover an emergency on a stale session lease", async () => {
    const f = await fixture({
      line: (propertyId) => ({
        ...resolveLineSnapshot(undefined, propertyId).revision,
        lineId: "configured",
        revision: 2,
      }),
    });
    const s = await f.connect();
    const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!call) throw new Error("Missing call");
    await db
      .update(calls)
      .set({
        identityEpoch: randomUUID(),
        historyBoundary: JSON.stringify(retellHistoryBoundary([], [])),
        handoffReason: "emergency",
        handoffData: { emergencyType: "property", callbackNumber: null },
      })
      .where(eq(calls.id, call.id));
    await db
      .update(callLeases)
      .set({ generation: sql`${callLeases.generation} + 1` })
      .where(eq(callLeases.callId, call.id));
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "Flood" }],
    });
    await eventually(() => s.ws.readyState !== WebSocket.OPEN);
    expect(s.frames.some((frame) => frame.response_id === 1)).toBe(false);
    expect(f.contexts).toHaveLength(0);
  });
  it.each([false, true])(
    "recovers a persisted emergency after a stale pre-response sync, discard=%s",
    async (discard) => {
      const f = await fixture({
        line: (propertyId) => ({
          ...resolveLineSnapshot(undefined, propertyId).revision,
          lineId: "configured",
          revision: 2,
        }),
      });
      const s = await f.connect();
      const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
      if (!call) throw new Error("Missing call");
      await db
        .update(calls)
        .set({
          identityEpoch: randomUUID(),
          historyBoundary: discard
            ? '{"version":1,"kind":"discard"}'
            : JSON.stringify(retellHistoryBoundary([], [])),
          handoffReason: "emergency",
          handoffData: { emergencyType: "property", callbackNumber: null },
        })
        .where(eq(calls.id, call.id));
      s.send({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: discard ? "There is a flood" : "+15555550124" }],
      });
      const result = await s.final(1);
      if (discard) expect(result?.content).toContain("contact the office");
      expect(result?.end_call).toBe(discard ? true : undefined);
      expect(
        s.frames.filter((frame) => frame.response_id === 1 && frame.content_complete === true),
      ).toHaveLength(1);
      if (discard) {
        expect(f.contexts).toHaveLength(0);
        await eventually(() => s.ws.readyState !== WebSocket.OPEN);
      } else {
        expect(f.contexts[0]?.pendingEmergencyCallback).toBe(true);
        expect(f.prompts[0]).toBe("+15555550124");
        expect(s.ws.readyState).toBe(WebSocket.OPEN);
        s.send({
          interaction_type: "response_required",
          response_id: 2,
          transcript: [
            { role: "user", content: "There is a flood" },
            { role: "agent", content: String(result?.content) },
            { role: "user", content: "+15555550124" },
          ],
        });
        await s.final(2);
        expect(f.contexts[1]?.pendingEmergencyCallback).toBe(true);
        expect(
          s.frames.filter((frame) => frame.response_id === 1 && frame.content_complete === true),
        ).toHaveLength(1);
      }
    },
  );
  it("moves from tours to a confirmed department before the message fallback", async () => {
    const number = getExampleNumber("US", examples)?.number;
    if (!number) throw new Error("Missing example number");
    const tool = (name: string, input: unknown) => ({
      type: "tool_use",
      id: name,
      name,
      input,
      caller: { type: "direct" },
    });
    const scripts = [
      {
        content: [tool("select_workflow", { workflow_id: "leasing-route" })],
        stop_reason: "tool_use",
      },
      {
        content: [
          {
            type: "text",
            text: "Would you like me to connect you to Leasing office?",
            citations: null,
          },
        ],
        stop_reason: "end_turn",
      },
      { content: [tool("transfer_department", {})], stop_reason: "tool_use" },
    ];
    const create = vi.fn(async () => ({
      content: [{ type: "text", text: '{"emergency":false}' }],
      stop_reason: "end_turn",
    }));
    const anthropic = {
      messages: {
        create,
        stream() {
          const script = scripts.shift();
          if (!script) throw new Error("No script remains");
          return {
            async *[Symbol.asyncIterator]() {
              for (const block of script.content)
                if (block.type === "text" && "text" in block)
                  yield {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: block.text },
                  };
            },
            finalMessage: async () => script,
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const template = LINE_TEMPLATES.find((item) => item.id === "front_desk");
    if (!template) throw new Error("Missing template");
    const f = await fixture({
      anthropic,
      line: (propertyId) => ({
        schemaVersion: 1,
        lineId: "front-desk",
        propertyId,
        revision: 1,
        name: "Front desk",
        routing: { departments: [{ id: "leasing", label: "Leasing office", number }] },
        workflows: [
          ...template.workflows,
          {
            id: "leasing-route",
            kind: "custom",
            enabled: true,
            name: "Leasing",
            appliesWhen: "The caller asks for leasing",
            collectionIds: [],
            details: [],
            identification: "not_needed",
            outcome: "transfer",
            departmentId: "leasing",
          },
        ],
      }),
    });
    const destination = vi
      .spyOn(controlPlaneBridge, "bridgeRequest")
      .mockResolvedValue({ allowed: true });
    cleanup.push(async () => destination.mockRestore());
    const routingDecision = vi.spyOn(f.deps.callStore, "routingDecision");
    const socket = await f.connect();
    const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!call) throw new Error("Missing call");
    await db.insert(callWorkflows).values({ callId: call.id, workflowId: "tours" });
    const transcript = [{ role: "user", content: "Please connect me to leasing" }];
    socket.send({ interaction_type: "response_required", response_id: 1, transcript });
    await socket.final(1);
    expect(
      socket.frames.some(
        (frame) =>
          typeof frame.content === "string" &&
          frame.content.includes("connect you to Leasing office"),
      ),
    ).toBe(true);
    transcript.push(
      { role: "agent", content: "Would you like me to connect you to Leasing office?" },
      { role: "user", content: "Yes" },
    );
    socket.send({ interaction_type: "response_required", response_id: 2, transcript });
    const fallback = await socket.final(2);
    expect(fallback?.content).toBe(
      "I cannot connect you right now. I can take a message for the office.",
    );
    expect(fallback?.transfer_number).toBeUndefined();
    expect(await routingDecision.mock.results.at(-1)?.value).toMatchObject({
      department: { id: "leasing" },
      open: false,
    });
    expect(create).toHaveBeenCalledOnce();
    expect(f.logs.join("")).not.toContain("Routing emergency check did not complete");
    expect(
      (await db.select().from(callWorkflows).where(eq(callWorkflows.callId, call.id)))[0]
        ?.workflowId,
    ).toBe("leasing-route");
  });
  it("acts on a request the provider split into two caller turns right before a switch", async () => {
    const number = getExampleNumber("US", examples)?.number;
    if (!number) throw new Error("Missing example number");
    const tool = (name: string, input: unknown) => ({
      type: "tool_use",
      id: `${name}-${Math.random()}`,
      name,
      input,
      caller: { type: "direct" },
    });
    const offer = "Would you like me to connect you to Leasing office?";
    const scripts = [
      {
        content: [tool("select_workflow", { workflow_id: "leasing-route" })],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: offer, citations: null }], stop_reason: "end_turn" },
      {
        content: [tool("select_workflow", { workflow_id: "availability_answers" })],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: "Sure.", citations: null }], stop_reason: "end_turn" },
      {
        content: [tool("select_workflow", { workflow_id: "leasing-route" })],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: offer, citations: null }], stop_reason: "end_turn" },
      { content: [{ type: "text", text: offer, citations: null }], stop_reason: "end_turn" },
    ];
    const requests: Anthropic.MessageStreamParams[] = [];
    const anthropic = {
      messages: {
        create: vi.fn(async () => ({
          content: [{ type: "text", text: '{"emergency":false}' }],
          stop_reason: "end_turn",
        })),
        stream(params: Anthropic.MessageStreamParams) {
          requests.push(params);
          const script = scripts.shift();
          if (!script) throw new Error("No script remains");
          return {
            async *[Symbol.asyncIterator]() {
              for (const block of script.content)
                if (block.type === "text" && "text" in block)
                  yield {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: block.text },
                  };
            },
            finalMessage: async () => script,
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const template = LINE_TEMPLATES.find((item) => item.id === "front_desk");
    if (!template) throw new Error("Missing template");
    const f = await fixture({
      anthropic,
      line: (propertyId) => ({
        schemaVersion: 1,
        lineId: "front-desk",
        propertyId,
        revision: 1,
        name: "Front desk",
        routing: { departments: [{ id: "leasing", label: "Leasing office", number }] },
        workflows: [
          ...template.workflows,
          {
            id: "leasing-route",
            kind: "custom",
            enabled: true,
            name: "Leasing",
            appliesWhen: "The caller asks for leasing",
            collectionIds: [],
            details: [],
            identification: "not_needed",
            outcome: "transfer",
            departmentId: "leasing",
          },
        ],
      }),
    });
    const socket = await f.connect();
    const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!call) throw new Error("Missing call");
    await db.insert(callWorkflows).values({ callId: call.id, workflowId: "availability_answers" });
    const transcript: { role: "user" | "agent"; content: string }[] = [
      { role: "agent", content: "Thanks for calling. How can I help?" },
      { role: "user", content: "Do you have any two bedrooms?" },
      { role: "agent", content: "Cedar is two bed, two bath." },
      { role: "user", content: "I'd like to speak with someone at the leasing office." },
      { role: "user", content: "please." },
    ];
    socket.send({ interaction_type: "response_required", response_id: 1, transcript });
    expect((await socket.final(1))?.content ?? "").not.toContain("What can I help");
    const afterSwitch = JSON.stringify(requests[1]?.messages);
    expect(afterSwitch).toContain("I'd like to speak with someone at the leasing office. please.");
    expect(callerWordsIn(afterSwitch)).toEqual(["Do you have any two bedrooms?"]);
    expect(withoutCallerWords(afterSwitch)).not.toContain("two bedrooms");
    for (const earlier of ["Cedar", "How can I help?"]) expect(afterSwitch).not.toContain(earlier);
    expect(socket.frames.some((frame) => frame.content === offer)).toBe(true);
    expect((await getCallDetail(db, call.orgId, call.id))?.workflowSwitches).toMatchObject([
      { fromWorkflowId: "availability_answers", toWorkflowId: "leasing-route", turnIndex: 5 },
    ]);

    transcript.push(
      { role: "agent", content: offer },
      { role: "user", content: "No. What about one bedrooms?" },
    );
    socket.send({ interaction_type: "response_required", response_id: 2, transcript });
    await socket.final(2);
    const inAvailability = JSON.stringify(requests[3]);
    expect(inAvailability).toContain("No. What about one bedrooms?");
    for (const earlier of ["two bedrooms", "leasing office", "caller_earlier_words_json"])
      expect(inAvailability).not.toContain(earlier);
    transcript.push(
      { role: "agent", content: "Sure." },
      { role: "user", content: "Actually connect me to the leasing office." },
    );
    socket.send({ interaction_type: "response_required", response_id: 3, transcript });
    await socket.final(3);
    transcript.push({ role: "user", content: "please." });
    socket.send({ interaction_type: "response_required", response_id: 4, transcript });
    await socket.final(4);
    const nextTurn = JSON.stringify(requests.at(-1)?.messages);
    expect(nextTurn).toContain("Actually connect me to the leasing office.");
    expect(nextTurn).toContain("please.");
    expect(callerWordsIn(nextTurn)).toEqual([
      "Do you have any two bedrooms?",
      "I'd like to speak with someone at the leasing office.",
      "please.",
      "No. What about one bedrooms?",
    ]);
    for (const earlier of ["one bedrooms", "two bedrooms"])
      expect(withoutCallerWords(nextTurn)).not.toContain(earlier);
    expect(nextTurn).not.toContain("Sure.");
    expect(f.logs.join("")).not.toContain("workflow selection refused");
  });

  async function interruptedOfferCall(open = true) {
    const number = getExampleNumber("US", examples)?.number;
    if (!number) throw new Error("Missing example number");
    const tool = (name: string, input: unknown) => ({
      type: "tool_use",
      id: name,
      name,
      input,
      caller: { type: "direct" },
    });
    const offer = "Would you like me to connect you to Leasing office?";
    const allDay = [{ open: "00:00", close: "23:59" }];
    const scripts: { content: Record<string, unknown>[]; stop_reason: string; pause?: boolean }[] =
      [
        {
          content: [tool("select_workflow", { workflow_id: "leasing-route" })],
          stop_reason: "tool_use",
        },
        {
          content: [{ type: "text", text: offer, citations: null }],
          stop_reason: "end_turn",
          pause: true,
        },
        { content: [tool("transfer_department", {})], stop_reason: "tool_use" },
        {
          content: [{ type: "text", text: "Spoken after the transfer tool.", citations: null }],
          stop_reason: "end_turn",
        },
      ];
    const create = vi.fn(async (_body: { model: string }) => ({
      content: [{ type: "text", text: '{"emergency":false}' }],
      stop_reason: "end_turn",
    }));
    const anthropic = {
      messages: {
        create,
        stream(_body: unknown, options?: { signal?: AbortSignal }) {
          const script = scripts.shift();
          if (!script) throw new Error("No script remains");
          return {
            async *[Symbol.asyncIterator]() {
              for (const block of script.content) {
                if (block.type !== "text" || typeof block.text !== "string") continue;
                const parts = script.pause ? block.text.split(/(?<= me )/) : [block.text];
                for (const [index, text] of parts.entries()) {
                  if (index > 0) await sleep(1500, undefined, { signal: options?.signal });
                  yield {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text },
                  };
                }
              }
            },
            finalMessage: async () => script,
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const template = LINE_TEMPLATES.find((item) => item.id === "front_desk");
    if (!template) throw new Error("Missing template");
    const f = await fixture({
      anthropic,
      line: (propertyId) => ({
        schemaVersion: 1,
        lineId: "front-desk",
        propertyId,
        revision: 1,
        name: "Front desk",
        routing: {
          departments: [
            {
              id: "leasing",
              label: "Leasing office",
              number,
              officeHours: {
                monday: open ? allDay : [],
                tuesday: open ? allDay : [],
                wednesday: open ? allDay : [],
                thursday: open ? allDay : [],
                friday: open ? allDay : [],
                saturday: open ? allDay : [],
                sunday: open ? allDay : [],
                closures: [],
              },
            },
          ],
        },
        workflows: [
          ...template.workflows,
          {
            id: "leasing-route",
            kind: "custom",
            enabled: true,
            name: "Leasing",
            appliesWhen: "The caller asks for leasing",
            collectionIds: [],
            details: [],
            identification: "not_needed",
            outcome: "transfer",
            departmentId: "leasing",
          },
        ],
      }),
    });
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2030-01-02T12:00:00Z") });
    cleanup.push(async () => {
      vi.useRealTimers();
    });
    const routingDecision = vi.spyOn(f.deps.callStore, "routingDecision");
    const destination = vi
      .spyOn(controlPlaneBridge, "bridgeRequest")
      .mockResolvedValue({ allowed: true });
    cleanup.push(async () => destination.mockRestore());
    const socket = await f.connect();
    const transcript = [
      { role: "user", content: "I'd like to speak with someone at the leasing office." },
    ];
    socket.send({ interaction_type: "response_required", response_id: 1, transcript });
    const spoken = (id: number) =>
      socket.frames
        .filter((frame) => frame.response_id === id && typeof frame.content === "string")
        .map((frame) => String(frame.content))
        .join("")
        .replace(/\s+/g, " ")
        .trim();
    await eventually(() => spoken(1).endsWith("Would you like me"), 300);
    expect(socket.frames.some((frame) => frame.response_id === 1 && frame.content_complete)).toBe(
      false,
    );
    transcript.push({ role: "agent", content: spoken(1) }, { role: "user", content: "yes." });
    socket.send({ interaction_type: "response_required", response_id: 2, transcript });
    await socket.final(2);
    return { socket, transcript, spoken, scripts, create, routingDecision, offer, number };
  }
  it("asks a department offer the caller talked over once more and transfers on a yes to the full offer", async () => {
    const { socket, transcript, spoken, scripts, create, routingDecision, offer, number } =
      await interruptedOfferCall();
    expect(transcript[1]?.content).toBe("Would you like me");
    expect(spoken(2)).toBe(offer);
    expect(scripts).toHaveLength(2);
    transcript.push({ role: "agent", content: offer }, { role: "user", content: "Yes." });
    socket.send({ interaction_type: "response_required", response_id: 3, transcript });
    expect(await socket.final(3)).toMatchObject({
      content: "Connecting you to Leasing office now.",
      transfer_number: number,
    });
    expect(scripts.map((script) => script.content[0])).toEqual([
      { type: "text", text: "Spoken after the transfer tool.", citations: null },
    ]);
    expect((await routingDecision.mock.results.at(-1)?.value)?.department.id).toBe("leasing");
    expect(create.mock.calls.filter(([body]) => body.model === OPENING_ROUTER_MODEL)).toHaveLength(
      1,
    );
    expect(create.mock.calls.filter(([body]) => body.model !== OPENING_ROUTER_MODEL)).toHaveLength(
      2,
    );
  });
  it("leaves a talked-over offer to the model when the department is closed", async () => {
    const { spoken, scripts, offer } = await interruptedOfferCall(false);
    expect(spoken(2)).not.toBe(offer);
    expect(scripts).toHaveLength(0);
  });
  it("offers a message after the repeated department offer is also talked over", async () => {
    const { socket, transcript, spoken, scripts } = await interruptedOfferCall();
    transcript.push(
      { role: "agent", content: "Would you like me to connect" },
      { role: "user", content: "Yes, please." },
    );
    socket.send({ interaction_type: "response_required", response_id: 3, transcript });
    await socket.final(3);
    expect(spoken(3)).toBe("I can take a message for the office.");
    expect(scripts).toHaveLength(2);
    for (const id of [2, 3])
      expect(spoken(id)).not.toMatch(/right now|can.?t connect|cannot connect/i);
  });
  it.each([
    {
      heard: "no hold phrase",
      delays: [0, 0],
      fillers: {},
      offer: "Would you like me to connect you to Leasing office?",
    },
    {
      heard: "a hold phrase said for a stall",
      delays: [60, 0],
      fillers: { firstHoldPhraseMs: 20, secondHoldPhraseMs: 5000 },
      offer: "One moment. Would you like me to connect you to Leasing office?",
    },
    {
      heard: "both hold phrases",
      delays: [60, 200],
      fillers: { firstHoldPhraseMs: 20, secondHoldPhraseMs: 60 },
      offer:
        "One moment. Still working on that. Would you like me to connect you to Leasing office?",
    },
  ])(
    "transfers after a confirmation to an offer spoken after $heard",
    async ({ delays, fillers, offer: expectedOffer }) => {
      const number = getExampleNumber("US", examples)?.number;
      if (!number) throw new Error("Missing example number");
      const tool = (name: string, input: unknown) => ({
        type: "tool_use",
        id: name,
        name,
        input,
        caller: { type: "direct" },
      });
      const scripts: {
        content: { type: string; text?: string; citations?: null }[];
        stop_reason: string;
        delayMs?: number;
      }[] = [
        {
          content: [tool("select_workflow", { workflow_id: "leasing-route" })],
          stop_reason: "tool_use",
          delayMs: delays[0] ?? 0,
        },
        {
          content: [
            {
              type: "text",
              text: "Would you like me to connect you to Leasing office?",
              citations: null,
            },
          ],
          stop_reason: "end_turn",
          delayMs: delays[1] ?? 0,
        },
        { content: [tool("transfer_department", {})], stop_reason: "tool_use" },
        {
          content: [{ type: "text", text: "Transfer refused by the tool.", citations: null }],
          stop_reason: "end_turn",
        },
      ];
      const create = vi.fn(async (_body: { model: string }) => ({
        content: [{ type: "text", text: '{"emergency":false}' }],
        stop_reason: "end_turn",
      }));
      const anthropic = {
        messages: {
          create,
          stream() {
            const script = scripts.shift();
            if (!script) throw new Error("No script remains");
            return {
              async *[Symbol.asyncIterator]() {
                if (script.delayMs) await sleep(script.delayMs);
                for (const block of script.content)
                  if (block.type === "text" && "text" in block)
                    yield {
                      type: "content_block_delta",
                      index: 0,
                      delta: { type: "text_delta", text: block.text },
                    };
              },
              finalMessage: async () => script,
              abort() {},
            };
          },
        },
      } as unknown as Anthropic;
      const allDay = [{ open: "00:00", close: "23:59" }];
      const template = LINE_TEMPLATES.find((item) => item.id === "front_desk");
      if (!template) throw new Error("Missing template");
      const f = await fixture({
        anthropic,
        ...fillers,
        line: (propertyId) => ({
          schemaVersion: 1,
          lineId: "front-desk",
          propertyId,
          revision: 1,
          name: "Front desk",
          routing: {
            departments: [
              {
                id: "leasing",
                label: "Leasing office",
                number,
                officeHours: {
                  monday: allDay,
                  tuesday: allDay,
                  wednesday: allDay,
                  thursday: allDay,
                  friday: allDay,
                  saturday: allDay,
                  sunday: allDay,
                  closures: [],
                },
              },
            ],
          },
          workflows: [
            ...template.workflows,
            {
              id: "leasing-route",
              kind: "custom",
              enabled: true,
              name: "Leasing",
              appliesWhen: "The caller asks for leasing",
              collectionIds: [],
              details: [],
              identification: "not_needed",
              outcome: "transfer",
              departmentId: "leasing",
            },
          ],
        }),
      });
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2030-01-02T12:00:00Z") });
      cleanup.push(async () => {
        vi.useRealTimers();
      });
      const destination = vi
        .spyOn(controlPlaneBridge, "bridgeRequest")
        .mockResolvedValue({ allowed: true });
      cleanup.push(async () => destination.mockRestore());
      const socket = await f.connect();
      const transcript = [
        { role: "user", content: "I'd like to speak with someone at the leasing office, please. " },
      ];
      socket.send({ interaction_type: "response_required", response_id: 1, transcript });
      await socket.final(1);
      const offer = socket.frames
        .filter((frame) => frame.response_id === 1 && typeof frame.content === "string")
        .map((frame) => String(frame.content))
        .join("")
        .replace(/\s+/g, " ")
        .trim();
      expect(offer).toBe(expectedOffer);
      const switchLines = f.logs
        .map((line) => JSON.parse(line))
        .filter((record) => record.responseId === 1);
      expect(switchLines).toContainEqual(
        expect.objectContaining({ msg: "workflow selected", transitionMs: expect.any(Number) }),
      );
      const selectedLine = f.logs.find((line) => line.includes('"msg":"workflow selected"'));
      expect(selectedLine?.match(/"callId":/g)).toHaveLength(1);
      expect(selectedLine?.match(/"component":/g)).toHaveLength(1);
      expect(JSON.parse(selectedLine ?? "{}").component).toBe("agent-tools");
      expect(
        switchLines
          .filter((record) => record.msg === "turn context ready")
          .map((r) => r.transitions),
      ).toEqual([0, 1]);
      expect(switchLines).toContainEqual(
        expect.objectContaining({
          msg: "turn context ready",
          transitions: 1,
          contextMs: expect.any(Number),
          offersMs: expect.any(Number),
          identityMs: expect.any(Number),
          workflowStateMs: expect.any(Number),
        }),
      );
      expect(
        switchLines.filter((record) => record.msg === "model call").map((r) => r.definitionsMs),
      ).toEqual([expect.any(Number), expect.any(Number)]);
      transcript.push(
        { role: "agent", content: offer },
        { role: "user", content: "Yes, please. " },
      );
      socket.send({ interaction_type: "response_required", response_id: 2, transcript });
      const result = await socket.final(2);
      expect(result?.content).not.toContain("Transfer refused by the tool.");
      expect(scripts.map((script) => script.content[0])).toEqual([
        { type: "text", text: "Transfer refused by the tool.", citations: null },
      ]);
      expect(
        create.mock.calls.filter(([body]) => body.model === OPENING_ROUTER_MODEL),
      ).toHaveLength(1);
      expect(
        create.mock.calls.filter(([body]) => body.model !== OPENING_ROUTER_MODEL),
      ).toHaveLength(1);
      expect(result).toMatchObject({
        content: "Connecting you to Leasing office now.",
        transfer_number: number,
      });
    },
  );
  it("isolates verified status from a later message across transition and reconnect", async () => {
    const requests: Anthropic.MessageStreamParams[] = [];
    const tool = (id: string, name: string, input: unknown) => ({
      type: "tool_use",
      id,
      name,
      input,
      caller: { type: "direct" },
    });
    const text = (value: string) => ({ type: "text", text: value, citations: null });
    const scripts = [
      {
        content: [tool("select-status", "select_workflow", { workflow_id: "request_status" })],
        stop_reason: "tool_use",
      },
      {
        content: [
          tool("lookup", "lookup_resident", { name: "Sam", unit_label: "4B" }),
          tool("status", "get_open_work_orders", {}),
        ],
        stop_reason: "tool_use",
      },
      { content: [text("Your secret repair is open.")], stop_reason: "end_turn" },
      {
        content: [tool("select-message", "select_workflow", { workflow_id: "office_message" })],
        stop_reason: "tool_use",
      },
      { content: [text("What message should I send?")], stop_reason: "end_turn" },
      {
        content: [
          tool("save", "save_custom_message", {
            body: "Please repair the gate",
            callerStatedName: null,
            callerStatedCallback: null,
            details: [],
          }),
        ],
        stop_reason: "tool_use",
      },
      { content: [text("Your message is saved.")], stop_reason: "end_turn" },
    ];
    const anthropic = {
      messages: {
        stream(params: Anthropic.MessageStreamParams) {
          requests.push(params);
          const script = scripts.shift();
          if (!script) throw new Error("No script remains");
          return {
            async *[Symbol.asyncIterator]() {
              for (const block of script.content)
                if (block.type === "text" && "text" in block)
                  yield {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: block.text },
                  };
            },
            finalMessage: async () => script,
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const template = LINE_TEMPLATES.find((item) => item.id === "front_desk");
    if (!template) throw new Error("Missing template");
    const f = await fixture({
      anthropic,
      line: (propertyId) => ({
        schemaVersion: 1,
        lineId: "front-desk",
        propertyId,
        revision: 1,
        name: "Front desk",
        workflows: template.workflows,
      }),
    });
    const [unit] = await db
      .insert(units)
      .values({ propertyId: f.propertyId, label: "4B" })
      .returning();
    if (!unit) throw new Error("Missing unit");
    const [resident] = await db
      .insert(residents)
      .values({ orgId: f.orgId, unitId: unit.id, name: "Sam" })
      .returning();
    if (!resident) throw new Error("Missing resident");
    const [order] = await db
      .insert(workOrders)
      .values({
        orgId: f.orgId,
        propertyId: f.propertyId,
        unitId: unit.id,
        residentId: resident.id,
        title: "SECRET_REPAIR",
        description: "SECRET_DETAILS",
        category: "plumbing",
        priority: "routine",
        status: "open",
      })
      .returning();
    if (!order) throw new Error("Missing order");
    let s = await f.connect();
    const transcript = [{ role: "user", content: "I am Sam in 4B. What is my status?" }];
    s.send({ interaction_type: "response_required", response_id: 1, transcript });
    await s.final(1);
    expect(JSON.stringify(requests[2])).toContain("SECRET_REPAIR");
    transcript.push(
      { role: "agent", content: "Your secret repair is open." },
      { role: "user", content: "I want to leave a message." },
    );
    s.send({ interaction_type: "response_required", response_id: 2, transcript });
    await s.final(2);
    transcript.push({ role: "agent", content: "What message should I send?" });
    s.send({ interaction_type: "update_only", transcript, turntaking: "user_turn" });
    s.ws.close();
    await new Promise<void>((resolve) => s.ws.once("close", resolve));
    await sleep(30);
    s = await f.connect();
    transcript.push({ role: "user", content: "Please repair the gate" });
    s.send({ interaction_type: "response_required", response_id: 1, transcript });
    await s.final(1);
    expect(await db.select().from(officeMessages)).toHaveLength(1);
    for (const request of requests.slice(4)) {
      const serialized = JSON.stringify(request);
      expect(serialized).not.toContain("SECRET_REPAIR");
      expect(serialized).not.toContain("SECRET_DETAILS");
      expect(serialized).not.toContain(order.id);
      expect(serialized).not.toContain("Your secret repair is open.");
    }
    expect(s.frames.some((frame) => frame.content === "Your message is saved.")).toBe(true);
    expect(JSON.stringify(s.frames)).not.toContain("SECRET_REPAIR");
  });
  it("saves a message requested in the same turn as a status workflow transition", async () => {
    const requests: Anthropic.MessageStreamParams[] = [];
    const tool = (id: string, name: string, input: unknown) => ({
      type: "tool_use",
      id,
      name,
      input,
      caller: { type: "direct" },
    });
    const text = (value: string) => ({ type: "text", text: value, citations: null });
    const scripts = [
      {
        content: [tool("select-status", "select_workflow", { workflow_id: "request_status" })],
        stop_reason: "tool_use",
      },
      { content: [text("What's your name?")], stop_reason: "end_turn" },
      { content: [text("What is your unit number?")], stop_reason: "end_turn" },
      {
        content: [tool("lookup", "lookup_resident", { name: "Marcus Bell", unit_label: "five D" })],
        stop_reason: "tool_use",
      },
      { content: [tool("status", "get_open_work_orders", {})], stop_reason: "tool_use" },
      { content: [text("Your request is open.")], stop_reason: "end_turn" },
      {
        content: [tool("select-message", "select_workflow", { workflow_id: "office_message" })],
        stop_reason: "tool_use",
      },
      {
        content: [
          tool("save", "save_custom_message", {
            body: "Please follow up with the status.",
            callerStatedName: "Marcus Bell",
            callerStatedCallback: null,
            details: [],
          }),
        ],
        stop_reason: "tool_use",
      },
      {
        content: [
          tool("end", "end_call", {
            reason: "resolved",
            farewell: "Goodbye.",
            summary: null,
            callback_for: null,
          }),
        ],
        stop_reason: "tool_use",
      },
      { content: [text("Goodbye.")], stop_reason: "end_turn" },
    ];
    const anthropic = {
      messages: {
        stream(params: Anthropic.MessageStreamParams) {
          requests.push(params);
          const script = scripts.shift();
          if (!script) throw new Error("No script remains");
          return {
            async *[Symbol.asyncIterator]() {
              for (const block of script.content)
                if (block.type === "text" && "text" in block)
                  yield {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: block.text },
                  };
            },
            finalMessage: async () => script,
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const template = LINE_TEMPLATES.find((item) => item.id === "front_desk");
    if (!template) throw new Error("Missing template");
    const f = await fixture({
      anthropic,
      line: (propertyId) => ({
        schemaVersion: 1,
        lineId: "front-desk",
        propertyId,
        revision: 1,
        name: "Front desk",
        workflows: template.workflows,
      }),
    });
    const [unit] = await db
      .insert(units)
      .values({ propertyId: f.propertyId, label: "5D" })
      .returning();
    if (!unit) throw new Error("Missing unit");
    const [resident] = await db
      .insert(residents)
      .values({ orgId: f.orgId, unitId: unit.id, name: "Marcus Bell" })
      .returning();
    if (!resident) throw new Error("Missing resident");
    await db.insert(workOrders).values({
      orgId: f.orgId,
      propertyId: f.propertyId,
      unitId: unit.id,
      residentId: resident.id,
      title: "Repair bathroom exhaust fan",
      description: "Fan",
      category: "hvac",
      priority: "routine",
      status: "open",
    });
    const s = await f.connect();
    const transcript = [
      { role: "user", content: "I want to check the status of my maintenance request." },
    ];
    s.send({ interaction_type: "response_required", response_id: 1, transcript });
    await s.final(1);
    transcript.push(
      { role: "agent", content: "What's your name?" },
      { role: "user", content: "Marcus Bell." },
    );
    s.send({ interaction_type: "response_required", response_id: 2, transcript });
    await s.final(2);
    transcript.push(
      { role: "agent", content: "What is your unit number?" },
      { role: "user", content: "Unit five D." },
    );
    s.send({ interaction_type: "response_required", response_id: 3, transcript });
    await s.final(3);
    expect(JSON.stringify(requests[4])).toContain("Caller confirmed for unit 5D");
    expect(JSON.stringify(requests[5])).toContain("Repair bathroom exhaust fan");
    transcript.push(
      { role: "agent", content: "Your request is open." },
      { role: "user", content: "Please leave a message with the status you just gave me." },
    );
    const before = requests.length;
    s.send({ interaction_type: "response_required", response_id: 4, transcript });
    await s.final(4);
    expect(requests.length - before).toBe(3);
    expect(
      s.frames.filter((frame) => frame.response_id === 4).map((frame) => frame.content),
    ).toContain("Goodbye.");
    expect(await db.select().from(officeMessages)).toHaveLength(1);
    expect(JSON.stringify(requests[before + 2])).toContain("The office message was saved");
    expect(JSON.stringify(requests.slice(before + 1))).not.toContain("Repair bathroom exhaust fan");
    expect(JSON.stringify(requests.at(-1))).toContain("The office message was saved");
  });
  it("collects and saves a configured message across caller turns", async () => {
    const requests: Anthropic.MessageStreamParams[] = [];
    const tool = (name: string, input: unknown) => ({
      type: "tool_use",
      id: name,
      name,
      input,
      caller: { type: "direct" },
    });
    const scripts = [
      { content: [tool("select_workflow", { workflow_id: "inquiry" })], stop_reason: "tool_use" },
      {
        content: [{ type: "text", text: "What is your name?", citations: null }],
        stop_reason: "end_turn",
      },
      {
        content: [{ type: "text", text: "What are the other details?", citations: null }],
        stop_reason: "end_turn",
      },
      {
        content: [
          tool("save_custom_message", {
            body: "Seeking a home",
            callerStatedName: "Sam",
            callerStatedCallback: null,
            details: [
              { index: 0, value: "Sam" },
              { index: 1, value: "5550101234" },
              { index: 2, value: "2026-12-01" },
              { index: 3, value: 2 },
            ],
          }),
        ],
        stop_reason: "tool_use",
      },
      {
        content: [{ type: "text", text: "I saved your message.", citations: null }],
        stop_reason: "end_turn",
      },
    ];
    const anthropic = {
      messages: {
        stream(params: Anthropic.MessageStreamParams) {
          requests.push(params);
          const script = scripts.shift();
          if (!script) throw new Error("No script remains");
          return {
            async *[Symbol.asyncIterator]() {
              for (const block of script.content)
                if (block.type === "text" && "text" in block)
                  yield {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: block.text },
                  };
            },
            finalMessage: async () => script,
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const template = LINE_TEMPLATES.find((item) => item.id === "prospective_tenants");
    if (!template) throw new Error("Missing template");
    const f = await fixture({
      anthropic,
      line: (propertyId) => ({
        schemaVersion: 1,
        lineId: "prospective",
        propertyId,
        revision: 1,
        name: "Prospective",
        workflows: legacyInquiryWorkflows(template.workflows),
      }),
    });
    const s = await f.connect();
    const transcript = [{ role: "user", content: "I want to leave a message.\nSeeking a home" }];
    s.send({ interaction_type: "response_required", response_id: 1, transcript });
    await s.final(1);
    transcript.push(
      { role: "agent", content: "What is your name?" },
      { role: "user", content: "Sam" },
    );
    s.send({ interaction_type: "response_required", response_id: 2, transcript });
    await s.final(2);
    transcript.push(
      { role: "agent", content: "What are the other details?" },
      { role: "user", content: "5550101234, 2026-12-01, 2 bedrooms" },
    );
    s.send({ interaction_type: "response_required", response_id: 3, transcript });
    await s.final(3);
    expect(await db.select().from(officeMessages)).toHaveLength(1);
    expect(JSON.stringify(requests[3])).toContain("Seeking a home");
    expect(JSON.stringify(requests[3])).toContain("Sam");
    expect(JSON.stringify(requests[3])).toContain("5550101234");
  });

  it("returns to availability after an interrupted opening is resynchronized", async () => {
    const tool = (id: string, workflow_id: string) => ({
      type: "tool_use",
      id,
      name: "select_workflow",
      input: { workflow_id },
      caller: { type: "direct" },
    });
    const text = (value: string) => ({ type: "text", text: value, citations: null });
    const scripts = [
      { content: [tool("availability", "availability_answers")], stop_reason: "tool_use" },
      { content: [text("Would you like an office inquiry?")], stop_reason: "end_turn" },
      { content: [text("What is your name?")], stop_reason: "end_turn" },
      { content: [tool("inquiry", "inquiry")], stop_reason: "tool_use" },
      { content: [text("How can I help you today?")], stop_reason: "end_turn" },
      { content: [text("Noted.")], stop_reason: "end_turn" },
      { content: [tool("availability-again", "availability_answers")], stop_reason: "tool_use" },
      { content: [text("I can check that.")], stop_reason: "end_turn" },
    ];
    const requests: Anthropic.MessageStreamParams[] = [];
    const anthropic = {
      messages: {
        stream(params: Anthropic.MessageStreamParams) {
          requests.push(params);
          const script = scripts.shift();
          if (!script) throw new Error("No script remains");
          return {
            async *[Symbol.asyncIterator]() {
              for (const block of script.content)
                if (block.type === "text" && "text" in block)
                  yield {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: block.text },
                  };
            },
            finalMessage: async () => script,
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const template = LINE_TEMPLATES.find((item) => item.id === "prospective_tenants");
    if (!template) throw new Error("Missing template");
    const f = await fixture({
      anthropic,
      line: (propertyId) => ({
        schemaVersion: 1,
        lineId: "prospective",
        propertyId,
        revision: 1,
        name: "Prospective",
        workflows: template.workflows,
      }),
    });
    const s = await f.connect();
    const transcript: { role: "user" | "agent"; content: string }[] = [
      { role: "agent", content: "Thanks for call" },
      { role: "user", content: "I have children and need two bedrooms." },
    ];
    s.send({ interaction_type: "response_required", response_id: 1, transcript });
    await s.final(1);
    const [firstCall] = await db.select().from(calls).where(eq(calls.orgId, f.orgId));
    if (!firstCall) throw new Error("Missing call");
    await f.deps.callStore.appendTurn(firstCall.id, {
      role: "tool",
      content: "private-tool-output-canary",
      toolName: "search_listings",
      toolInput: { query: "private-tool-input-canary" },
      toolOutput: { output: "private-tool-output-canary", isError: false },
    });
    transcript.push(
      { role: "agent", content: "Would you like an office inquiry?" },
      { role: "user", content: "Yes, June first. Use this number." },
    );
    s.send({ interaction_type: "response_required", response_id: 2, transcript });
    await s.final(2);
    transcript.push(
      { role: "agent", content: "What is your name?" },
      { role: "user", content: "Morgan Ellis, +15550001111" },
    );
    s.send({ interaction_type: "response_required", response_id: 3, transcript });
    await s.final(3);
    const inquiryRequest = JSON.stringify(requests.at(-1));
    expect(inquiryRequest).toContain("Morgan Ellis");
    expect(inquiryRequest).toContain("+15550001111");
    expect(inquiryRequest).not.toContain("I have children");
    expect(inquiryRequest).not.toContain("Yes, June first");
    expect(inquiryRequest).not.toContain("caller_earlier_words_json");
    expect(inquiryRequest).not.toContain("Would you like an office inquiry?");
    expect(inquiryRequest).not.toContain("The server verified the resident");
    expect(inquiryRequest).not.toContain("private-tool-");
    const [inquiryCall] = await db.select().from(calls).where(eq(calls.orgId, f.orgId));
    expect(inquiryCall).toMatchObject({ residentId: null, unitId: null, lookupEvidence: null });
    transcript.push(
      { role: "agent", content: "How can I help you today?" },
      { role: "user", content: "I hope to move in June." },
    );
    s.send({ interaction_type: "response_required", response_id: 4, transcript });
    await s.final(4);
    expect(JSON.stringify(requests.at(-1))).toContain("Morgan Ellis, +15550001111");
    expect(JSON.stringify(requests.at(-1))).not.toContain("I have children");
    expect(JSON.stringify(requests.at(-1))).not.toContain("private-tool-");
    transcript[0] = { role: "agent", content: "Thanks for calling." };
    transcript.push(
      { role: "agent", content: "Noted." },
      { role: "user", content: "What two-bedroom homes are available?" },
    );
    const [before] = await db.select().from(calls).where(eq(calls.orgId, f.orgId));
    if (!before) throw new Error("Missing call");
    const toolsBefore = (await f.deps.callStore.listTurns(before.id)).filter(
      (turn) => turn.role === "tool",
    );
    const boundary = parseHistoryBoundary(before.historyBoundary);
    expect(boundary.kind).toBe("retell");
    if (boundary.kind !== "retell") throw new Error("Missing Retell boundary");
    expect(boundary.toolIds.every((id) => toolsBefore.some((turn) => turn.id === id))).toBe(true);
    expect(retellBoundaryMatches(boundary, transcript, toolsBefore)).toBe(false);
    s.send({ interaction_type: "update_only", transcript });
    s.send({ interaction_type: "response_required", response_id: 5, transcript });
    await s.final(5);
    const [call] = await db.select().from(calls).where(eq(calls.orgId, f.orgId));
    if (!call) throw new Error("Missing call");
    const [active] = await db.select().from(callWorkflows).where(eq(callWorkflows.callId, call.id));
    expect(active?.workflowId).toBe("availability_answers");
    expect(JSON.stringify(requests.at(-1))).not.toContain("I have children");
    expect(JSON.stringify(requests.at(-1))).not.toContain("Morgan Ellis");
    expect(JSON.stringify(requests.at(-1))).not.toContain("+15550001111");
    expect(JSON.stringify(requests.at(-1))).not.toContain("private-tool-");
    expect(call).toMatchObject({ residentId: null, unitId: null, lookupEvidence: null });
    expect(JSON.stringify(requests.at(-1))).toContain("What two-bedroom homes are available?");
  });

  it("switches workflows after Retell grows a caller turn inside the hidden prefix", async () => {
    const tool = (id: string, workflow_id: string) => ({
      type: "tool_use",
      id,
      name: "select_workflow",
      input: { workflow_id },
      caller: { type: "direct" },
    });
    const text = (value: string) => ({ type: "text", text: value, citations: null });
    const scripts = [
      { content: [tool("availability", "availability_answers")], stop_reason: "tool_use" },
      { content: [text("Would you like a leasing message?")], stop_reason: "end_turn" },
      { content: [tool("inquiry", "inquiry")], stop_reason: "tool_use" },
      { content: [text("What move-in date?")], stop_reason: "end_turn" },
      { content: [text("Noted.")], stop_reason: "end_turn" },
      { content: [text("Thanks.")], stop_reason: "end_turn" },
    ];
    const requests: Anthropic.MessageStreamParams[] = [];
    const anthropic = {
      messages: {
        stream(params: Anthropic.MessageStreamParams) {
          requests.push(params);
          const script = scripts.shift();
          if (!script) throw new Error("No script remains");
          return {
            async *[Symbol.asyncIterator]() {
              for (const block of script.content)
                if (block.type === "text" && "text" in block)
                  yield {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: block.text },
                  };
            },
            finalMessage: async () => script,
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const template = LINE_TEMPLATES.find((item) => item.id === "prospective_tenants");
    if (!template) throw new Error("Missing template");
    const f = await fixture({
      anthropic,
      line: (propertyId) => ({
        schemaVersion: 1,
        lineId: "prospective",
        propertyId,
        revision: 1,
        name: "Prospective",
        workflows: template.workflows,
      }),
    });
    const s = await f.connect();
    const transcript: { role: "user" | "agent"; content: string }[] = [
      { role: "user", content: "Do you " },
      { role: "agent", content: "Thanks for calling. How can I help?" },
      { role: "user", content: "have a floor plan Sorry. " },
    ];
    s.send({ interaction_type: "response_required", response_id: 1, transcript });
    await s.final(1);
    transcript[2] = {
      role: "user",
      content: "have a floor plan Sorry. You have a three bedroom floor plan called Juniper? ",
    };
    transcript.push(
      { role: "agent", content: "Would you like a leasing message?" },
      { role: "user", content: "Yes. Morgan Ellis, +15550001111." },
    );
    s.send({ interaction_type: "update_only", transcript });
    s.send({ interaction_type: "response_required", response_id: 2, transcript });
    await s.final(2);
    const [call] = await db.select().from(calls).where(eq(calls.orgId, f.orgId));
    if (!call) throw new Error("Missing call");
    const [active] = await db.select().from(callWorkflows).where(eq(callWorkflows.callId, call.id));
    expect(active?.workflowId).toBe("inquiry");
    const inquiry = JSON.stringify(requests.at(-1));
    expect(inquiry).toContain("Morgan Ellis, +15550001111.");
    for (const earlier of ["Do you", "floor plan", "Juniper", "Would you like a leasing message?"])
      expect(inquiry).not.toContain(earlier);
    transcript[4] = { role: "user", content: "Yes. Morgan Ellis, +15550001111. Around June." };
    transcript.push(
      { role: "agent", content: "What move-in date?" },
      { role: "user", content: "June first." },
    );
    s.send({ interaction_type: "response_required", response_id: 3, transcript });
    await s.final(3);
    const later = JSON.stringify(requests.at(-1));
    expect(later).toContain("June first.");
    for (const earlier of [
      "Do you",
      "floor plan",
      "Juniper",
      "Would you like a leasing message?",
      "Morgan",
      "What move-in date?",
    ])
      expect(later).not.toContain(earlier);
    transcript.push(
      { role: "agent", content: "Noted." },
      { role: "user", content: "Two bedrooms." },
    );
    s.send({ interaction_type: "response_required", response_id: 4, transcript });
    await s.final(4);
    const resumed = JSON.stringify(requests.at(-1));
    expect(resumed).toContain("Noted.");
    expect(resumed).toContain("Two bedrooms.");
    for (const earlier of ["Do you", "Juniper", "Morgan", "What move-in date?", "June first."])
      expect(resumed).not.toContain(earlier);
    const logged = f.logs.join("");
    expect(logged).not.toContain("workflow selection refused");
    for (const content of ["Juniper", "Morgan", "Do you"]) expect(logged).not.toContain(content);
  });

  it("switches with the old prefix hidden when a revision cannot be placed, and refuses dropped turns", async () => {
    const f = await fixture({
      line: (propertyId) => ({
        schemaVersion: 1,
        lineId: "prospective",
        propertyId,
        revision: 1,
        name: "Prospective",
        workflows: LINE_TEMPLATES.find((item) => item.id === "prospective_tenants")?.workflows,
      }),
    });
    const s = await f.connect();
    const opening = [
      { role: "agent" as const, content: "PRIVATE greeting" },
      { role: "user" as const, content: "PRIVATE question" },
    ];
    s.send({ interaction_type: "response_required", response_id: 1, transcript: opening });
    await s.final(1);
    const [call] = await db.select().from(calls).where(eq(calls.orgId, f.orgId));
    if (!call?.identityEpoch) throw new Error("Missing call");
    const first = await transitionWorkflow(db, {
      callId: call.id,
      orgId: call.orgId,
      propertyId: call.propertyId,
      expectedEpoch: call.identityEpoch,
      workflowId: "availability_answers",
      allowedCollectionIds: new Set(),
      retellTranscript: opening,
    });
    const revised = [
      { role: "agent" as const, content: "PRIVATE greeting, revised" },
      { role: "user" as const, content: "PRIVATE question" },
      { role: "agent" as const, content: "PRIVATE answer" },
      { role: "user" as const, content: "Please take an inquiry." },
    ];
    const second = await transitionWorkflow(db, {
      callId: call.id,
      orgId: call.orgId,
      propertyId: call.propertyId,
      expectedEpoch: first.epoch,
      workflowId: "inquiry",
      allowedCollectionIds: new Set(),
      retellTranscript: revised,
    });
    expect(second.historyRevision).toEqual({
      storedCount: 2,
      currentCount: 4,
      firstDifference: { index: 0, storedRole: "agent", currentRole: "agent", prefix: true },
    });
    const [after] = await db.select().from(calls).where(eq(calls.id, call.id));
    const boundary = parseHistoryBoundary(after?.historyBoundary);
    expect(cutRetellHistory(boundary, revised, []).transcript).toEqual([]);
    expect(boundary).toMatchObject({ transitionCallerInput: "Please take an inquiry." });
    expect(boundary.kind === "retell" && boundary.callerInputs?.at(-1)).toBe(
      "Please take an inquiry.",
    );
    await expect(
      transitionWorkflow(db, {
        callId: call.id,
        orgId: call.orgId,
        propertyId: call.propertyId,
        expectedEpoch: second.epoch,
        workflowId: "availability_answers",
        allowedCollectionIds: new Set(),
        retellTranscript: revised.slice(0, 2),
      }),
    ).rejects.toMatchObject({
      category: "history_mismatch",
      revision: { storedCount: 4, currentCount: 2 },
    });
  });

  it("completes a configured property emergency callback on a later turn", async () => {
    const requests: Anthropic.MessageStreamParams[] = [];
    const emergency = (callback_number: string | null) => ({
      type: "tool_use",
      id: `emergency-${callback_number ?? "initial"}`,
      name: "escalate_emergency",
      input: {
        summary: "Flood",
        category: null,
        emergency_type: "property",
        callback_number,
        caller_name: null,
        caller_unit: null,
      },
      caller: { type: "direct" },
    });
    const scripts = [
      { content: [emergency(null)], stop_reason: "tool_use" },
      {
        content: [{ type: "text", text: "What number should the office call?", citations: null }],
        stop_reason: "end_turn",
      },
      { content: [emergency("+15555550124")], stop_reason: "tool_use" },
    ];
    const anthropic = {
      messages: {
        stream(params: Anthropic.MessageStreamParams) {
          requests.push(params);
          const script = scripts.shift();
          if (!script) throw new Error("No script remains");
          return {
            async *[Symbol.asyncIterator]() {
              for (const block of script.content)
                if (block.type === "text" && "text" in block)
                  yield {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: block.text },
                  };
            },
            finalMessage: async () => script,
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const f = await fixture({
      anthropic,
      line: (propertyId) => ({
        ...resolveLineSnapshot(undefined, propertyId).revision,
        lineId: "configured",
        revision: 2,
      }),
    });
    const s = await f.connect();
    const transcript = [{ role: "user", content: "There is a flood" }];
    s.send({ interaction_type: "response_required", response_id: 1, transcript });
    await s.final(1);
    transcript.push(
      { role: "agent", content: "What number should the office call?" },
      { role: "user", content: "+15555550124" },
    );
    s.send({ interaction_type: "response_required", response_id: 2, transcript });
    await s.final(2);
    const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    expect(call?.handoffData).toMatchObject({ callbackNumber: "+15555550124" });
    expect(JSON.stringify(requests[2])).toContain("property emergency has already been logged");
    expect(await db.select().from(workOrders)).toHaveLength(1);
  });
  it("runs a configured binding with an anonymous opening and snapshot", async () => {
    const f = await fixture({
      line: (propertyId) => ({
        ...resolveLineSnapshot(undefined, propertyId).revision,
        lineId: "front-desk",
        revision: 2,
      }),
    });
    const socket = await f.connect();
    expect(socket.frames[1]?.content).toContain("Thanks for calling. How can I help?");
    socket.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "I have a question" }],
    });
    await socket.final(1);
    expect(f.contexts[0]).toMatchObject({
      workflowSelectionEnabled: true,
      callerVerified: false,
      resident: null,
      unit: null,
      recognition: { tier: "anonymous" },
    });
    const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    expect(JSON.parse(call?.sessionConfigSnapshot ?? "null")).toMatchObject({
      kind: "configured",
      revision: { lineId: "front-desk", revision: 2 },
    });
    socket.ws.terminate();
  });
  describe("the opening greeting", () => {
    const configuredLine = (templateId: string | null) => (propertyId: string) => {
      const template = LINE_TEMPLATES.find((item) => item.id === (templateId ?? "front_desk"));
      if (!template) throw new Error("Missing template");
      return {
        schemaVersion: 1,
        lineId: "front-desk",
        propertyId,
        revision: 1,
        name: template.name,
        ...(templateId ? { template: { id: template.id, version: template.version } } : {}),
        workflows: template.workflows,
      };
    };
    const rename = (propertyId: string, name: string) =>
      db.update(properties).set({ name }).where(eq(properties.id, propertyId));
    const reconnect = async (f: Awaited<ReturnType<typeof fixture>>) => {
      let socket: Awaited<ReturnType<typeof f.connect>> | undefined;
      await eventually(async () => {
        try {
          socket = await f.connect();
          return true;
        } catch (error) {
          if (error instanceof Error && error.message.includes("HTTP 409")) return false;
          throw error;
        }
      });
      if (!socket) throw new Error("no socket");
      return socket;
    };
    const answered = async (
      socket: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["connect"]>>,
    ) => {
      socket.send({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: "I have a question" }],
      });
      await socket.final(1);
      return socket.frames.filter((frame) => frame.response_id === 1).map((frame) => frame.content);
    };

    it("greets a Front desk line with the property's name, not as the maintenance line", async () => {
      const f = await fixture({ line: configuredLine("front_desk") });
      const socket = await f.connect();
      expect(socket.frames[1]).toMatchObject({
        response_id: 0,
        content: "This call may be recorded. Thanks for calling Maple Court. How can I help?",
        content_complete: true,
      });
      expect((await answered(socket)).join("")).toBe("How can I help?");
      socket.ws.terminate();
    });

    it("greets a Front desk line with the property's name and no notice when recording notices are off", async () => {
      const f = await fixture({ line: configuredLine("front_desk") });
      await db
        .update(organizations)
        .set({ recordingDisclosureEnabled: false })
        .where(eq(organizations.id, f.orgId));
      const socket = await f.connect();
      expect(socket.frames[1]?.content).toBe("Thanks for calling Maple Court. How can I help?");
      socket.ws.terminate();
    });

    it.each([
      ["a Maintenance line", "maintenance"],
      ["a Leasing line", "prospective_tenants"],
      ["a Blank line", "blank"],
      ["a configured line with no template", null],
    ])("keeps the plain greeting on %s", async (_label, templateId) => {
      const f = await fixture({ line: configuredLine(templateId) });
      const socket = await f.connect();
      expect(socket.frames[1]?.content).toBe(
        "This call may be recorded. Thanks for calling. How can I help?",
      );
      socket.ws.terminate();
    });

    it.each(["", "   "])("keeps the plain greeting when the property name is %j", async (name) => {
      const f = await fixture({ line: configuredLine("front_desk") });
      await rename(f.propertyId, name);
      const socket = await f.connect();
      expect(socket.frames[1]?.content).toBe(
        "This call may be recorded. Thanks for calling. How can I help?",
      );
      expect((await answered(socket)).join("")).toBe("How can I help?");
      socket.ws.terminate();
    });

    it("keeps the plain greeting and the call when the property read fails", async () => {
      const f = await fixture({ line: configuredLine("front_desk") });
      const findFirst = db.query.properties.findFirst.bind(db.query.properties);
      const read = vi
        .spyOn(db.query.properties, "findFirst")
        .mockImplementation((config) =>
          config?.columns && "name" in config.columns && Object.keys(config.columns).length === 1
            ? (Promise.reject(new Error("database is locked")) as unknown as ReturnType<
                typeof findFirst
              >)
            : findFirst(config),
        );
      try {
        const socket = await f.connect();
        expect(socket.frames[1]?.content).toBe(
          "This call may be recorded. Thanks for calling. How can I help?",
        );
        expect(read).toHaveBeenCalled();
        expect((await answered(socket)).join("")).toBe("How can I help?");
        socket.ws.terminate();
      } finally {
        read.mockRestore();
      }
    });

    it("speaks a property name with digits in words and keeps it written in the history and the transcript", async () => {
      const f = await fixture({ line: configuredLine("front_desk") });
      await rename(f.propertyId, "1200 Harbor Lofts");
      const socket = await f.connect();
      const spoken =
        "This call may be recorded. Thanks for calling one thousand two hundred Harbor Lofts. How can I help?";
      const written =
        "This call may be recorded. Thanks for calling 1200 Harbor Lofts. How can I help?";
      expect(socket.frames[1]?.content).toBe(spoken);
      const transcript = [
        { role: "agent", content: spoken },
        { role: "user", content: "I have a question" },
      ] as const;
      socket.send({ interaction_type: "response_required", response_id: 1, transcript });
      await socket.final(1);
      expect(f.contexts.at(-1)?.retellTranscript?.[0]?.content).toBe(written);
      const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
      if (!call) throw new Error("missing call");
      const stored = async () =>
        (await f.deps.callStore.listTurns(call.id))
          .filter((turn) => turn.role === "agent")
          .map((turn) => turn.content);
      f.setRemote({
        call_status: "ended",
        end_timestamp: Date.now(),
        transcript_object: [...transcript, { role: "agent", content: "How can I help?" }],
      });
      expect((await f.webhook("call_ended")).status).toBe(204);
      expect(await stored()).toEqual([written, "How can I help?"]);
    });

    it.each([
      ["an invalid snapshot", () => "{}"],
      [
        "a Front desk snapshot for another property",
        () =>
          JSON.stringify({
            kind: "configured",
            revision: configuredLine("front_desk")("other-property"),
          }),
      ],
    ])(
      "refuses a Front desk call whose stored line becomes %s, before any greeting",
      async (_label, snapshot) => {
        const f = await fixture({ line: configuredLine("front_desk") });
        const socket = await f.connect();
        socket.ws.terminate();
        await db
          .update(calls)
          .set({ sessionConfigSnapshot: snapshot() })
          .where(eq(calls.providerCallId, remoteCall.call_id));
        await expect(f.connect()).rejects.toThrow("HTTP 503");
        expect(f.contexts).toHaveLength(0);
      },
    );

    it("keeps a reconnected Front desk call's greeting written in the history", async () => {
      const f = await fixture({ line: configuredLine("front_desk") });
      await rename(f.propertyId, "1200 Harbor Lofts");
      const first = await f.connect();
      const spoken = first.frames[1]?.content;
      first.ws.terminate();
      await eventually(() => first.ws.readyState === WebSocket.CLOSED);
      const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
      if (!call) throw new Error("missing call");
      await f.deps.callStore.syncRetellTranscript(call.id, [
        { role: "agent", content: String(spoken) },
      ]);
      const socket = await reconnect(f);
      socket.send({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [
          { role: "agent", content: String(spoken) },
          { role: "user", content: "I have a question" },
        ],
      });
      await socket.final(1);
      expect(f.contexts.at(-1)?.retellTranscript?.[0]?.content).toBe(
        "This call may be recorded. Thanks for calling 1200 Harbor Lofts. How can I help?",
      );
      socket.ws.terminate();
    });

    it("greets the next call with the line a live apply published and keeps a call in progress on its own", async () => {
      const f = await fixture({ line: configuredLine("front_desk") });
      const apply = (templateId: string, revision: number, callId: string) =>
        fetch(`${f.baseUrl}/internal/line-bindings`, {
          method: "PUT",
          headers: {
            authorization: "Bearer internal-token-0123456789",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            bindings: [
              {
                agentId: remoteCall.agent_id,
                phoneNumber: remoteCall.to_number,
                propertyId: f.propertyId,
                line: { ...configuredLine(templateId)(f.propertyId), revision },
              },
            ],
          }),
        }).then((response) => {
          expect(response.status).toBe(200);
          f.setRemote({ call_id: callId });
        });
      const named = "This call may be recorded. Thanks for calling Maple Court. How can I help?";
      const plain = "This call may be recorded. Thanks for calling. How can I help?";

      const inProgress = await f.connect();
      expect(inProgress.frames[1]?.content).toBe(named);
      inProgress.ws.terminate();
      await eventually(() => inProgress.ws.readyState === WebSocket.CLOSED);

      await apply("maintenance", 2, "call_after_maintenance");
      const plainCall = await f.connect();
      expect(plainCall.frames[1]?.content).toBe(plain);
      plainCall.ws.terminate();

      f.setRemote({ call_id: remoteCall.call_id });
      const resumed = await reconnect(f);
      expect(resumed.frames[1]?.content).toBe(named);
      resumed.ws.terminate();

      await apply("front_desk", 3, "call_after_front_desk");
      const namedCall = await f.connect();
      expect(namedCall.frames[1]?.content).toBe(named);
      namedCall.ws.terminate();
    });
  });
  it("does not restore recognition or personalize a configured greeting", async () => {
    const f = await fixture();
    await db
      .update(organizations)
      .set({ callerRecognition: "greet_first_name" })
      .where(eq(organizations.id, f.orgId));
    const [unit] = await db
      .insert(units)
      .values({ propertyId: f.propertyId, label: "5D" })
      .returning();
    await db.insert(residents).values({
      orgId: f.orgId,
      unitId: unit?.id,
      name: "Marcus Bell",
      firstName: "Marcus",
      phone: "+18435550106",
    });
    f.setRemote({ from_number: "+18435550106" });
    const call = await f.deps.callStore.createRetellInbound({
      orgId: f.orgId,
      propertyId: f.propertyId,
      providerCallId: remoteCall.call_id,
      fromNumber: "+18435550106",
      toNumber: remoteCall.to_number,
      startedAt: new Date(),
    });
    expect(call.recognition.tier).toBe("recognized");
    const snapshot = { ...resolveLineSnapshot(undefined, f.propertyId), kind: "configured" };
    await db
      .update(calls)
      .set({ sessionConfigSnapshot: JSON.stringify(snapshot) })
      .where(eq(calls.id, call.id));
    const retried = await f.deps.callStore.createRetellInbound({
      orgId: f.orgId,
      propertyId: f.propertyId,
      providerCallId: remoteCall.call_id,
      fromNumber: "+18435550106",
      toNumber: remoteCall.to_number,
      startedAt: new Date(),
    });
    expect(retried.recognition).toEqual({ tier: "anonymous", reason: "disabled" });
    const socket = await f.connect();
    expect(socket.frames[1]?.content).toContain("Thanks for calling. How can I help?");
    expect(String(socket.frames[1]?.content)).not.toContain("Marcus");
    socket.ws.terminate();
  });

  it("does not publish a generated response after snapshot corruption", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture({
      respond: async function* () {
        await gate;
        yield { type: "text", delta: "must not escape" };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "hello" }],
    });
    await eventually(() => f.prompts.length > 0);
    await db
      .update(calls)
      .set({ sessionConfigSnapshot: "{}" })
      .where(eq(calls.providerCallId, remoteCall.call_id));
    release();
    await eventually(() => s.ws.readyState !== WebSocket.OPEN);
    expect(JSON.stringify(s.frames)).not.toContain("must not escape");
  });
  it("rejects a corrupt snapshot on reconnect before greeting or agent construction", async () => {
    const f = await fixture();
    const socket = await f.connect();
    socket.ws.terminate();
    await db
      .update(calls)
      .set({ sessionConfigSnapshot: "{}" })
      .where(eq(calls.providerCallId, remoteCall.call_id));
    await expect(f.connect()).rejects.toThrow("HTTP 503");
    expect(f.contexts).toHaveLength(0);
    expect(f.logs.some((line) => line.includes("session configuration unavailable"))).toBe(true);
  });
  it("sends the first greeting after a rejected websocket handshake", async () => {
    const f = await fixture();
    const url = new URL(f.baseUrl);
    const socket = connect(Number(url.port), url.hostname);
    const response = new Promise<string>((resolve, reject) => {
      let data = "";
      socket.on("data", (chunk) => {
        data += chunk.toString();
      });
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
    });
    socket.write(
      `GET /retell/llm/${secret}/${remoteCall.call_id} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: invalid\r\n\r\n`,
    );
    expect(await response).toContain("400 Bad Request");
    await eventually(async () => {
      try {
        const s = await f.connect();
        expect(s.frames[1]).toMatchObject({
          content:
            "This call may be recorded. Thanks for calling the maintenance line. What can I help you with?",
        });
        s.ws.terminate();
        return true;
      } catch (error) {
        if (error instanceof Error && error.message.includes("HTTP 409")) return false;
        throw error;
      }
    }, 900);
  });
  it("sends the configured interruption sensitivity once per socket, before any response, and again on reconnect", async () => {
    const f = await fixture({ interruptionSensitivity: "0.7" });
    const opened = async () => {
      for (;;) {
        try {
          const socket = await f.connect();
          await eventually(() => socket.frames.some((frame) => frame.response_id === 0));
          return socket;
        } catch (error) {
          if (!(error instanceof Error && error.message.includes("HTTP 409"))) throw error;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
    };
    const update = {
      response_type: "update_agent",
      agent_config: { interruption_sensitivity: 0.7 },
    };
    const first = await opened();
    first.ws.terminate();
    const second = await opened();
    second.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "My sink is leaking." }],
    });
    await second.final(1);
    second.ws.terminate();
    for (const { frames } of [first, second]) {
      expect(frames.filter((frame) => frame.response_type === "update_agent")).toEqual([update]);
      expect(frames.findIndex((frame) => frame.response_type === "update_agent")).toBeLessThan(
        frames.findIndex((frame) => frame.response_type === "response"),
      );
      expect(frames[0]?.response_type).toBe("config");
    }
    const started = f.logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.msg === "Retell session started");
    expect(started.map((line) => line.interruptionSensitivity)).toEqual([0.7, 0.7]);
  });
  it("sends no agent update when interruption sensitivity is unset", async () => {
    const f = await fixture();
    const socket = await f.connect();
    socket.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "My sink is leaking." }],
    });
    await socket.final(1);
    expect(socket.frames.some((frame) => frame.response_type === "update_agent")).toBe(false);
    expect(
      f.logs
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((line) => line.msg === "Retell session started")?.interruptionSensitivity,
    ).toBeNull();
  });
  it("replays the greeting on reconnect until spoken history is established", async () => {
    const f = await fixture();
    const first = await f.connect();
    const content = first.frames[1]?.content;
    first.ws.terminate();
    await eventually(async () => {
      try {
        const next = await f.connect();
        expect(next.frames[1]?.content).toBe(content);
        next.ws.terminate();
        return true;
      } catch (error) {
        if (error instanceof Error && error.message.includes("HTTP 409")) return false;
        throw error;
      }
    });
  });
  it("does not replay the greeting after caller speech and an old initialization marker", async () => {
    const f = await fixture();
    const first = await f.connect();
    const row = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!row) throw new Error("Missing call");
    first.send({
      interaction_type: "update_only",
      transcript: [{ role: "user", content: "Hello" }],
      turntaking: "user_turn",
    });
    await eventually(async () =>
      (await f.deps.callStore.listTurns(row.id)).some((turn) => turn.role === "caller"),
    );
    first.ws.terminate();
    await f.deps.callStore.appendTurn(row.id, {
      role: "system",
      content: "Retell socket initialized",
    });
    await eventually(async () => {
      try {
        const next = await f.connect();
        expect(next.frames[1]?.content).toBe("This call may be recorded.");
        next.ws.terminate();
        return true;
      } catch (error) {
        if (error instanceof Error && error.message.includes("HTTP 409")) return false;
        throw error;
      }
    });
  });
  it.each([
    { enabled: true, text: null, previous: "This call may be", replay: true },
    {
      enabled: true,
      text: null,
      previous: "This call may be recorded. Thanks for calling.",
      replay: false,
    },
    {
      enabled: true,
      text: "New disclosure.",
      previous: "New disclosure. Thanks for calling.",
      replay: false,
    },
    { enabled: false, text: null, previous: "Hello.", replay: false },
  ])(
    "uses complete disclosure evidence on reconnect: $previous",
    async ({ enabled, text, previous, replay }) => {
      const f = await fixture();
      await db
        .update(organizations)
        .set({ recordingDisclosureEnabled: enabled, recordingDisclosureText: text })
        .where(eq(organizations.id, f.orgId));
      const first = await f.connect();
      const row = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
      if (!row) throw new Error("Missing call");
      first.send({
        interaction_type: "update_only",
        transcript: [{ role: "agent", content: previous }],
        turntaking: "user_turn",
      });
      await eventually(async () =>
        (await f.deps.callStore.listTurns(row.id)).some((turn) => turn.role === "agent"),
      );
      first.ws.terminate();
      await eventually(async () => {
        try {
          const next = await f.connect();
          expect(next.frames[1]?.content).toBe(
            replay ? (text ?? "This call may be recorded.") : "",
          );
          next.ws.terminate();
          return true;
        } catch (error) {
          if (error instanceof Error && error.message.includes("HTTP 409")) return false;
          throw error;
        }
      });
    },
  );
  it("repeats only the disclosure if the setting changes mid-call", async () => {
    const f = await fixture();
    const first = await f.connect();
    const row = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!row) throw new Error("Missing call");
    first.send({
      interaction_type: "update_only",
      transcript: [{ role: "agent", content: "This call may be recorded. Thanks for calling." }],
      turntaking: "user_turn",
    });
    await eventually(async () =>
      (await f.deps.callStore.listTurns(row.id)).some((turn) => turn.role === "agent"),
    );
    await db
      .update(organizations)
      .set({ recordingDisclosureText: "Changed." })
      .where(eq(organizations.id, f.orgId));
    first.ws.terminate();
    await eventually(async () => {
      try {
        const next = await f.connect();
        expect(next.frames[1]?.content).toBe("Changed.");
        next.ws.terminate();
        return true;
      } catch (error) {
        if (error instanceof Error && error.message.includes("HTTP 409")) return false;
        throw error;
      }
    });
  });

  it.each(["call_ended", "call_analyzed"])(
    "finalizes and exports usage once after binding removal for %s",
    async (event) => {
      const f = await fixture();
      expect((await f.webhook("call_started")).status).toBe(204);
      const original = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
      if (!original) throw new Error("Missing call");
      f.deps.config.RETELL_BINDINGS = [];
      expect((await f.webhook("call_started")).status).toBe(503);
      f.setRemote({
        call_status: "ended",
        end_timestamp: Date.now(),
        duration_ms: 12500,
        transcript_object: [{ role: "user", content: "The sink leaks" }],
      });
      expect((await f.webhook("call_started")).status).toBe(503);
      expect((await f.webhook(event)).status).toBe(204);
      expect((await f.webhook(event)).status).toBe(204);
      const row = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
      expect(row).toMatchObject({
        id: original.id,
        orgId: original.orgId,
        propertyId: original.propertyId,
        fromNumber: original.fromNumber,
        toNumber: original.toNumber,
        sessionConfigSnapshot: original.sessionConfigSnapshot,
        status: "completed",
        durationSeconds: 13,
      });
      expect(await f.deps.callStore.listTurns(original.id)).toHaveLength(1);
      const response = await fetch(`${f.baseUrl}/internal/usage`, {
        headers: { authorization: "Bearer internal-token-0123456789" },
      });
      expect(response.status).toBe(200);
      const usage = (await response.json()) as {
        calls: { callId: string; durationSeconds: number }[];
      };
      expect(usage.calls).toHaveLength(1);
      expect(usage.calls[0]).toMatchObject({ callId: original.id, durationSeconds: 13 });
    },
  );

  it("refuses unknown or mismatched calls without a binding", async () => {
    const f = await fixture();
    f.deps.config.RETELL_BINDINGS = [];
    expect((await f.webhook("call_started")).status).toBe(503);
    f.setRemote({ call_status: "ended", end_timestamp: Date.now(), transcript_object: [] });
    expect((await f.webhook("call_ended")).status).toBe(503);
    f.deps.config.RETELL_BINDINGS = [
      { agentId: remoteCall.agent_id, phoneNumber: remoteCall.to_number, propertyId: f.propertyId },
    ];
    expect((await f.webhook("call_started")).status).toBe(204);
    f.deps.config.RETELL_BINDINGS = [];
    for (const patch of [{ from_number: "+15550001111" }, { to_number: "+15550002222" }]) {
      f.setRemote({
        from_number: remoteCall.from_number,
        to_number: remoteCall.to_number,
        ...patch,
      });
      expect((await f.webhook("call_ended")).status).toBe(503);
    }
    expect((await f.deps.callStore.findByProviderId("retell", remoteCall.call_id))?.status).toBe(
      "in_progress",
    );
  });
  it("releases a blackholed connection promptly so Retell can reconnect", async () => {
    const f = await fixture();
    const first = await f.connect();
    const transport = (first.ws as unknown as { _socket: Socket })._socket;
    transport.pause();
    try {
      await sleep(4500);
      const replacement = await f.connect();
      replacement.send({ interaction_type: "ping_pong", timestamp: 42 });
      await eventually(() =>
        replacement.frames.some((frame) => frame.response_type === "ping_pong"),
      );
    } finally {
      transport.resume();
      first.ws.terminate();
    }
  });
  it("logs one watchdog stop with the frame gap and no payload when inbound frames stop", async () => {
    const f = await fixture({ idleTimeoutMs: 300 });
    const s = await f.connect();
    await new Promise<void>((resolve) => s.ws.once("close", resolve));
    await eventually(() => f.adapter.liveSessions() === 0);
    const stops = sessionStops(f.logs);
    expect(stops).toHaveLength(1);
    const [stop] = stops;
    expect(stop).toMatchObject({
      level: 40,
      reason: "watchdog",
      callId: await localCallId(f.deps.callStore),
    });
    expect(stop?.gapMs).toBeGreaterThanOrEqual(300);
    expect(Object.keys(stop ?? {}).sort()).toEqual(
      ["callId", "gapMs", "hostname", "level", "module", "msg", "pid", "reason", "time"].sort(),
    );
  });

  it("logs a lost call lease as one lease_lost stop", async () => {
    const leases = new SqliteCallLeases(db);
    let lose: (() => void) | undefined;
    const f = await fixture({
      leases: {
        acquire: async (callId) => {
          const lease = await leases.acquire(callId);
          return (
            lease && {
              ...lease,
              onLost: (fn) => {
                lose = fn;
                lease.onLost(fn);
              },
            }
          );
        },
      },
    });
    const s = await f.connect();
    const closed = new Promise<void>((resolve) => s.ws.once("close", resolve));
    lose?.();
    await closed;
    await eventually(() => f.adapter.liveSessions() === 0);
    expect(sessionStops(f.logs)).toEqual([
      expect.objectContaining({
        level: 40,
        reason: "lease_lost",
        callId: await localCallId(f.deps.callStore),
      }),
    ]);
  });

  it("logs a caller hangup as one drain stop and never as a watchdog stop", async () => {
    const f = await fixture();
    const s = await f.connect();
    s.send({
      interaction_type: "update_only",
      transcript: [{ role: "user", content: "My sink is leaking" }],
    });
    await sleep(30);
    s.ws.close();
    await eventually(() => sessionStops(f.logs).length > 0);
    await eventually(() => f.adapter.liveSessions() === 0);
    expect(sessionStops(f.logs)).toEqual([
      expect.objectContaining({
        level: 30,
        reason: "drain",
        callId: await localCallId(f.deps.callStore),
      }),
    ]);
    expect(Object.keys(sessionStops(f.logs)[0] ?? {}).sort()).toEqual(
      ["callId", "hostname", "level", "module", "msg", "pid", "reason", "time"].sort(),
    );
  });

  it("authenticates before upgrading, binds from API data, rejects spoofed tenant routing and redacts URL secrets", async () => {
    const f = await fixture();
    await expect(f.connect("wrong-secret")).rejects.toThrow("HTTP 401");
    expect(f.api.getCall).not.toHaveBeenCalled();
    f.setRemote({ agent_id: "another_agent" });
    await expect(f.connect()).rejects.toThrow("HTTP 503");
    expect(await db.select().from(calls)).toHaveLength(0);
    f.setRemote({ agent_id: remoteCall.agent_id });
    const s = await f.connect();
    s.send({
      interaction_type: "call_details",
      call: { metadata: { propertyId: "spoof" }, to_number: "+19999999999" },
    });
    s.send({ interaction_type: "ping_pong", timestamp: 123 });
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "Hello" }],
    });
    await s.final(1);
    expect(s.frames).toContainEqual({ response_type: "ping_pong", timestamp: 123 });
    expect(f.contexts[0]?.property.id).toBe(f.propertyId);
    expect(f.contexts[0]?.providerCallId).toBe(remoteCall.call_id);
    expect(f.contexts[0]?.callSid).toBeNull();
    expect(f.logs.join("")).not.toContain(secret);
    expect(f.logs.join("")).not.toContain(apiKey);
    const rows = await db.select().from(calls);
    expect(rows[0]).toMatchObject({
      provider: "retell",
      providerCallId: remoteCall.call_id,
      twilioCallSid: null,
      propertyId: f.propertyId,
    });
  });

  it("accepts a configured previous socket secret beside the current one and logs neither", async () => {
    const previous = "previous_socket_secret_0123456789012345678";
    const f = await fixture({ previousSecret: previous });
    for (const [socketSecret, callId] of [
      [previous, "call_previous_secret"],
      [secret, "call_current_secret"],
    ] as const) {
      f.setRemote({ call_id: callId });
      const s = await f.connect(socketSecret, callId);
      s.send({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: "Hello" }],
      });
      await s.final(1);
      s.ws.close();
    }
    await expect(f.connect("x".repeat(previous.length))).rejects.toThrow("HTTP 401");
    expect(
      (await fetch(`${f.baseUrl}/retell/llm/${previous}/socket-probe-not-a-call`)).status,
    ).toBe(400);
    expect(f.logs.join("")).not.toContain(previous);
    expect(f.logs.join("")).not.toContain(secret);
  });

  it("counts a live call session from its socket until it closes", async () => {
    const f = await fixture();
    const status = async () => {
      const response = await fetch(`${f.baseUrl}/internal/status`, {
        headers: { authorization: "Bearer internal-token-0123456789" },
      });
      return ((await response.json()) as { telephony: { liveCallSessions: number } }).telephony
        .liveCallSessions;
    };
    expect(await status()).toBe(0);
    const s = await f.connect();
    expect(await status()).toBe(1);
    s.ws.close();
    await eventually(async () => (await status()) === 0);
  });

  it("releases a suspended cell's session count when the handshake never completes", async () => {
    const f = await fixture({ suspended: true });
    const status = async () => {
      const response = await fetch(`${f.baseUrl}/internal/status`, {
        headers: { authorization: "Bearer internal-token-0123456789" },
      });
      return ((await response.json()) as { telephony: { liveCallSessions: number } }).telephony
        .liveCallSessions;
    };
    const { port } = new URL(f.baseUrl);
    const raw = connect(Number(port), "127.0.0.1");
    await new Promise<void>((resolve) => raw.once("connect", () => resolve()));
    raw.write(
      `GET /retell/llm/${secret}/${remoteCall.call_id} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    await eventually(async () => (await status()) === 1);
    raw.destroy();
    await eventually(async () => (await status()) === 0, 900);
  }, 15_000);

  it("matches nothing through an empty previous socket secret", async () => {
    const f = await fixture({ previousSecret: "" });
    expect((await fetch(`${f.baseUrl}/retell/llm//call_test`)).status).toBe(404);
    expect(
      (await fetch(`${f.baseUrl}/retell/llm/${"x".repeat(secret.length)}/call_test`)).status,
    ).toBe(401);
    expect((await fetch(`${f.baseUrl}/retell/llm/${secret}/call_test`)).status).toBe(400);
    expect(f.api.getCall).not.toHaveBeenCalled();
  });

  it("never treats a spoofable From number as verified resident identity", async () => {
    const f = await fixture();
    const [unit] = await db
      .insert(units)
      .values({ propertyId: f.propertyId, label: "1A" })
      .returning();
    await db.insert(residents).values({
      orgId: f.orgId,
      unitId: unit?.id,
      name: "Private Resident",
      phone: remoteCall.from_number,
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "What is my work order?" }],
    });
    await s.final(1);
    expect(f.contexts[0]?.callerVerified).toBe(false);
    expect(f.contexts[0]?.resident).toBeNull();
    expect(f.contexts[0]?.unit).toBeNull();
    expect(f.contexts[0]?.openWorkOrders).toEqual([]);
  });

  it("uses one failed reauthorization and continues an emergency anonymously", async () => {
    const f = await fixture();
    const s = await f.connect();
    const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!call) throw new Error("missing call");
    const [unit] = await db
      .insert(units)
      .values({ propertyId: f.propertyId, label: "4B" })
      .returning();
    if (!unit) throw new Error("missing unit");
    const [resident] = await db
      .insert(residents)
      .values({ orgId: f.orgId, unitId: unit.id, name: "Private Resident" })
      .returning();
    if (!resident) throw new Error("missing resident");
    await db
      .update(calls)
      .set({
        residentId: resident.id,
        unitId: unit.id,
        lookupEvidence: JSON.stringify({
          residentId: resident.id,
          unitId: unit.id,
          verifiedAt: Date.now(),
          nonce: randomUUID(),
        }),
        historyBoundary: JSON.stringify(retellHistoryBoundary([], [])),
        handoffReason: "emergency",
        handoffData: { emergencyType: "property", callbackNumber: null },
      })
      .where(eq(calls.id, call.id));
    await f.deps.callStore.appendTurn(call.id, {
      role: "tool",
      content: "private",
      toolName: "lookup_resident",
      toolOutput: { output: "Caller confirmed for unit 4B.", isError: false },
    });
    const check = vi
      .spyOn(f.deps.callStore, "authorizeIdentity")
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    try {
      s.send({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [
          { role: "agent", content: "private history" },
          { role: "agent", content: "Should the office call +15551234567?" },
          { role: "user", content: "There is a fire" },
        ],
      });
      await s.final(1);
      expect(check).toHaveBeenCalledTimes(1);
      expect(f.prompts.at(-1)).toBe("There is a fire");
      expect(f.contexts.at(-1)).toMatchObject({
        callerVerified: false,
        resident: null,
        unit: null,
        openWorkOrders: [],
        priorTurns: [],
        priorToolTurns: [],
        pendingEmergencyCallback: true,
        emergencyCallbackContextSanitized: true,
      });
      expect(f.contexts.at(-1)?.pendingEmergencyCallbackNumber).toBeUndefined();
    } finally {
      check.mockRestore();
    }
  });

  it("keeps a routing emergency callback anonymous after reconnect", async () => {
    const f = await fixture({
      line: (propertyId) => ({
        ...resolveLineSnapshot(undefined, propertyId).revision,
        lineId: "configured",
        revision: 2,
      }),
    });
    const first = await f.connect();
    const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!call) throw new Error("missing call");
    const [unit] = await db
      .insert(units)
      .values({ propertyId: f.propertyId, label: "4B" })
      .returning();
    if (!unit) throw new Error("missing unit");
    const [resident] = await db
      .insert(residents)
      .values({ orgId: f.orgId, unitId: unit.id, name: "Private Resident" })
      .returning();
    if (!resident) throw new Error("missing resident");
    const transcript = [{ role: "user" as const, content: "A pipe burst" }];
    await db
      .update(calls)
      .set({
        residentId: resident.id,
        unitId: unit.id,
        lookupEvidence: JSON.stringify({
          residentId: resident.id,
          unitId: unit.id,
          verifiedAt: Date.now(),
          nonce: randomUUID(),
        }),
        historyBoundary: JSON.stringify(
          retellHistoryBoundary(transcript, [], undefined, undefined, true, [], true),
        ),
        handoffReason: "emergency",
        handoffData: { emergencyType: "property", callbackNumber: null },
      })
      .where(eq(calls.id, call.id));
    await db
      .insert(callWorkflows)
      .values({ callId: call.id, workflowId: "emergencies" })
      .onConflictDoUpdate({ target: callWorkflows.callId, set: { workflowId: "emergencies" } });
    const check = vi.spyOn(f.deps.callStore, "authorizeIdentity").mockResolvedValue(true);
    const closed = new Promise<void>((resolve) => first.ws.once("close", () => resolve()));
    first.ws.close();
    await closed;
    const second = await f.connect();
    second.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [
        ...transcript,
        { role: "agent", content: "What number should the office call?" },
        { role: "user", content: "Use my number" },
      ],
    });
    await second.final(1);
    expect(check).toHaveBeenCalledOnce();
    expect(f.contexts.at(-1)).toMatchObject({
      callerVerified: false,
      resident: null,
      unit: null,
      priorToolTurns: [],
      pendingEmergencyCallback: true,
    });
    expect(f.contexts.at(-1)?.priorTurns.map((turn) => turn.content)).toContain("A pipe burst");
    check.mockRestore();
  });

  it("continues a text emergency without previously verified private history", async () => {
    const f = await fixture();
    await f.connect();
    const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!call) throw new Error("missing call");
    const [unit] = await db
      .insert(units)
      .values({ propertyId: f.propertyId, label: "4B" })
      .returning();
    if (!unit) throw new Error("missing unit");
    const [resident] = await db
      .insert(residents)
      .values({ orgId: f.orgId, unitId: unit.id, name: "Private Resident" })
      .returning();
    if (!resident) throw new Error("missing resident");
    await db
      .update(calls)
      .set({
        channel: "sms",
        residentId: resident.id,
        unitId: unit.id,
        lookupEvidence: JSON.stringify({
          residentId: resident.id,
          unitId: unit.id,
          verifiedAt: Date.now(),
          nonce: randomUUID(),
        }),
        historyBoundary: JSON.stringify(dbHistoryBoundary(-1)),
        pendingEmergencyCallback: true,
      })
      .where(eq(calls.id, call.id));
    await f.deps.callStore.appendTurn(call.id, {
      role: "tool",
      content: "private",
      toolName: "lookup_resident",
      toolOutput: { output: "Caller confirmed for unit 4B.", isError: false },
    });
    await f.deps.callStore.appendTurn(call.id, {
      role: "agent",
      content: "Should the office call +15551234567?",
    });
    const check = vi.spyOn(f.deps.callStore, "authorizeIdentity").mockResolvedValue(false);
    try {
      const service = new TextConversationService({
        db,
        log: f.deps.log,
        callStore: f.deps.callStore,
        voiceAgentFactory: f.deps.voiceAgentFactory,
        hub: new ConversationHub(),
      });
      if (!call.identityEpoch) throw new Error("missing identity epoch");
      await service.enqueue(call.id, "There is a fire", call.identityEpoch);
      await service.waitFor(call.id);
      expect(check).toHaveBeenCalledTimes(1);
      expect(f.prompts.at(-1)).toBe("There is a fire");
      expect(f.contexts.at(-1)).toMatchObject({
        callerVerified: false,
        resident: null,
        unit: null,
        openWorkOrders: [],
        priorTurns: [],
        priorToolTurns: [],
        pendingEmergencyCallback: true,
        emergencyCallbackContextSanitized: true,
      });
      expect(f.contexts.at(-1)?.pendingEmergencyCallbackNumber).toBeUndefined();
    } finally {
      check.mockRestore();
    }
  });

  it("completes a pending anonymous callback after reauthorization fails", async () => {
    const requests: Anthropic.MessageStreamParams[] = [];
    const anthropic = {
      messages: {
        stream(params: Anthropic.MessageStreamParams) {
          requests.push(params);
          return {
            async *[Symbol.asyncIterator]() {},
            finalMessage: async () => ({
              content: [
                {
                  type: "tool_use",
                  id: "callback",
                  name: "escalate_emergency",
                  input: {
                    summary: "Property emergency already logged",
                    category: null,
                    emergency_type: "property",
                    callback_number: "+15559876543",
                  },
                },
              ],
              stop_reason: "tool_use",
            }),
            abort: () => undefined,
          };
        },
      },
    } as unknown as Anthropic;
    const f = await fixture({ anthropic });
    const s = await f.connect();
    const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!call) throw new Error("missing call");
    const [unit] = await db
      .insert(units)
      .values({ propertyId: f.propertyId, label: "4B" })
      .returning();
    if (!unit) throw new Error("missing unit");
    const [resident] = await db
      .insert(residents)
      .values({ orgId: f.orgId, unitId: unit.id, name: "Private Resident" })
      .returning();
    if (!resident) throw new Error("missing resident");
    const [order] = await db
      .insert(workOrders)
      .values({
        orgId: f.orgId,
        propertyId: f.propertyId,
        callId: call.id,
        title: "Emergency",
        description: "Flooding",
        priority: "emergency",
      })
      .returning();
    if (!order) throw new Error("missing order");
    await db
      .update(calls)
      .set({
        residentId: resident.id,
        unitId: unit.id,
        lookupEvidence: JSON.stringify({
          residentId: resident.id,
          unitId: unit.id,
          verifiedAt: Date.now(),
          nonce: randomUUID(),
        }),
        historyBoundary: JSON.stringify(retellHistoryBoundary([], [])),
        pendingEmergencyCallback: true,
        handoffReason: "emergency",
        handoffData: { workOrderId: order.id, emergencyType: "property", callbackNumber: null },
      })
      .where(eq(calls.id, call.id));
    await f.deps.callStore.appendTurn(call.id, {
      role: "tool",
      content: "private",
      toolName: "lookup_resident",
      toolOutput: { output: "Caller confirmed for unit 4B.", isError: false },
    });
    const check = vi.spyOn(f.deps.callStore, "authorizeIdentity").mockResolvedValue(false);
    try {
      s.send({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [
          { role: "agent", content: "Private Resident, is +15551239999 the number?" },
          { role: "user", content: "Please call +15559876543" },
        ],
      });
      expect(await s.final(1)).toMatchObject({ end_call: true });
      const model = JSON.stringify(requests[0]?.messages);
      expect(model).toContain("property emergency has already been logged");
      expect(model).not.toContain("+15551239999");
      expect(model).toContain("+15559876543");
      expect(model).not.toContain("Private Resident");
      const orders = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
      expect(orders).toHaveLength(1);
      expect(orders[0]).toMatchObject({ residentId: null, unitId: null });
      expect(orders[0]?.description).toContain("Callback number the caller gave: +15559876543");
    } finally {
      check.mockRestore();
    }
  });

  it("retains the sanitized callback marker across repeated text reloads", async () => {
    const requests: Anthropic.MessageStreamParams[] = [];
    const anthropic = {
      messages: {
        stream(params: Anthropic.MessageStreamParams) {
          requests.push(params);
          const first = requests.length === 1;
          return {
            async *[Symbol.asyncIterator]() {
              if (first)
                yield {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: "What number should the office call?" },
                };
            },
            finalMessage: async () =>
              first
                ? {
                    content: [
                      {
                        type: "text",
                        text: "What number should the office call?",
                        citations: null,
                      },
                    ],
                    stop_reason: "end_turn",
                  }
                : {
                    content: [
                      {
                        type: "tool_use",
                        id: "callback",
                        name: "escalate_emergency",
                        input: {
                          summary: "Property emergency already logged",
                          category: null,
                          emergency_type: "property",
                          callback_number: "+15551234567",
                        },
                      },
                    ],
                    stop_reason: "tool_use",
                  },
            abort: () => undefined,
          };
        },
      },
    } as unknown as Anthropic;
    const f = await fixture({ anthropic });
    await f.connect();
    const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!call) throw new Error("missing call");
    const [unit] = await db
      .insert(units)
      .values({ propertyId: f.propertyId, label: "4B" })
      .returning();
    if (!unit) throw new Error("missing unit");
    const [resident] = await db
      .insert(residents)
      .values({ orgId: f.orgId, unitId: unit.id, name: "Private Resident" })
      .returning();
    if (!resident) throw new Error("missing resident");
    const [order] = await db
      .insert(workOrders)
      .values({
        orgId: f.orgId,
        propertyId: f.propertyId,
        callId: call.id,
        title: "Emergency",
        description: "Flooding",
        priority: "emergency",
      })
      .returning();
    if (!order) throw new Error("missing order");
    await db
      .update(calls)
      .set({
        channel: "sms",
        residentId: resident.id,
        unitId: unit.id,
        pendingEmergencyCallback: true,
        handoffReason: "emergency",
        handoffData: { workOrderId: order.id, emergencyType: "property", callbackNumber: null },
      })
      .where(eq(calls.id, call.id));
    await f.deps.callStore.appendTurn(call.id, {
      role: "tool",
      content: "private",
      toolName: "lookup_resident",
      toolOutput: { output: "Caller confirmed for unit 4B.", isError: false },
    });
    const check = vi.spyOn(f.deps.callStore, "authorizeIdentity").mockResolvedValue(false);
    try {
      const service = new TextConversationService({
        db,
        log: f.deps.log,
        callStore: f.deps.callStore,
        voiceAgentFactory: f.deps.voiceAgentFactory,
        hub: new ConversationHub(),
      });
      if (!call.identityEpoch) throw new Error("missing identity epoch");
      await service.enqueue(call.id, "Okay", call.identityEpoch);
      await service.waitFor(call.id);
      await service.enqueue(call.id, "+15551234567", call.identityEpoch);
      await service.waitFor(call.id);
      expect(requests).toHaveLength(2);
      for (const request of requests) {
        const history = JSON.stringify(request.messages);
        expect(history).toContain("property emergency has already been logged");
        expect(history).not.toContain("Private Resident");
      }
      const orders = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
      expect(orders).toHaveLength(1);
      expect(orders[0]).toMatchObject({ residentId: null, unitId: null });
      expect(orders[0]?.description).toContain("Callback number the caller gave: +15551234567");
    } finally {
      check.mockRestore();
    }
  });

  it("greets a recognized caller by first name once, attributes nobody and rebuilds the same recognition", async () => {
    const f = await fixture();
    await db
      .update(organizations)
      .set({ callerRecognition: "greet_first_name" })
      .where(eq(organizations.id, f.orgId));
    const [unit] = await db
      .insert(units)
      .values({ propertyId: f.propertyId, label: "5D" })
      .returning();
    const [marcus] = await db
      .insert(residents)
      .values({
        orgId: f.orgId,
        unitId: unit?.id,
        name: "Marcus Bell",
        firstName: "Marcus",
        phone: "+18435550106",
      })
      .returning();
    f.setRemote({ from_number: "+18435550106" });
    const s = await f.connect();
    expect(s.frames[1]).toMatchObject({
      response_id: 0,
      content:
        "This call may be recorded. Thanks for calling the maintenance line. What can I help you with?",
      no_interruption_allowed: true,
    });
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [
        { role: "agent", content: s.frames[1]?.content },
        { role: "user", content: "Yes. Is my repair still open?" },
      ],
    });
    await s.final(1);
    expect(f.contexts[0]?.recognition).toEqual({
      tier: "recognized",
      residentId: marcus?.id,
      unitId: unit?.id,
      firstName: "Marcus",
    });
    expect([f.contexts[0]?.resident, f.contexts[0]?.unit, f.contexts[0]?.callerVerified]).toEqual([
      null,
      null,
      false,
    ]);
    s.ws.terminate();
    await eventually(async () => {
      try {
        const again = await f.connect();
        expect(again.frames[1]).toMatchObject({ response_id: 0, content: "" });
        again.ws.terminate();
        return true;
      } catch {
        return false;
      }
    });
  });

  it("gives an unrecognized caller the standard Retell greeting", async () => {
    const f = await fixture();
    const s = await f.connect();
    expect(s.frames[1]).toMatchObject({
      response_id: 0,
      content:
        "This call may be recorded. Thanks for calling the maintenance line. What can I help you with?",
      no_interruption_allowed: true,
    });
  });

  it.each(["maintenance", "invalid", "validation_unavailable"] as const)(
    "delivers the legacy greeting and handles an emergency for %s bindings",
    async (state) => {
      const requests: Anthropic.MessageStreamParams[] = [];
      const anthropic = {
        messages: {
          stream(params: Anthropic.MessageStreamParams) {
            requests.push(params);
            return {
              async *[Symbol.asyncIterator]() {},
              finalMessage: async () => ({
                stop_reason: "tool_use",
                content: [
                  {
                    type: "tool_use",
                    id: "emergency",
                    name: "escalate_emergency",
                    input: {
                      summary: "Gas smell",
                      category: "safety",
                      emergency_type: "gas",
                      callback_number: null,
                      caller_name: null,
                      caller_unit: null,
                    },
                    caller: { type: "direct" },
                  },
                ],
              }),
              abort() {},
            };
          },
        },
      } as unknown as Anthropic;
      const f = await fixture({
        anthropic,
        ...(state === "maintenance"
          ? {}
          : {
              line: (propertyId: string) => ({
                ...resolveLineSnapshot(undefined, propertyId).revision,
                name: "distinctive private operator content",
                ...(state === "invalid" ? { schemaVersion: 2 } : {}),
              }),
            }),
      });
      const originalSelect = db.select.bind(db);
      const select =
        state === "validation_unavailable"
          ? vi.spyOn(db, "select").mockImplementation((...args) => {
              if (args[0]?.id === documents.id) throw new Error("collection lookup down");
              return originalSelect(...args);
            })
          : null;
      try {
        const socket = await f.connect();
        expect(socket.frames[1]).toMatchObject({
          response_id: 0,
          content:
            "This call may be recorded. Thanks for calling the maintenance line. What can I help you with?",
          no_interruption_allowed: true,
        });
        socket.send({
          interaction_type: "response_required",
          response_id: 1,
          transcript: [{ role: "user", content: "I smell gas" }],
        });
        await socket.final(1);
        const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
        expect(call?.handoffReason).toBe("emergency");
        expect(
          (await db.select().from(workOrders)).filter((order) => order.callId === call?.id),
        ).toHaveLength(1);
        expect(JSON.parse(call?.sessionConfigSnapshot ?? "null").kind).toBe("legacy");
        expect(JSON.stringify([socket.frames, requests, f.logs])).not.toContain(
          "distinctive private operator content",
        );
        socket.ws.terminate();
      } finally {
        select?.mockRestore();
      }
    },
  );

  it("logs fallback only once when initialization fails and admission is retried", async () => {
    const f = await fixture({ line: () => null });
    const lookup = vi
      .spyOn(recognition, "recognizeCaller")
      .mockRejectedValueOnce(new Error("temporary initialization failure"));
    try {
      await expect(f.connect()).rejects.toThrow("HTTP 503");
      const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
      expect(call).not.toBeNull();
      expect(await db.select().from(callInitializations)).toHaveLength(1);
      await db.update(callInitializations).set({ expiresAt: new Date(0) });
      const socket = await f.connect();
      expect(socket.frames[1]?.content).toContain("Thanks for calling the maintenance line.");
      expect(await db.select().from(callInitializations)).toHaveLength(0);
      expect(lookup).toHaveBeenCalledTimes(2);
      const fallbackLogs = f.logs
        .map((line) => JSON.parse(line))
        .filter((line) => line.msg === "Retell line unavailable, using Maintenance default");
      expect(fallbackLogs).toHaveLength(1);
      expect(fallbackLogs[0]).toMatchObject({
        level: 50,
        state: "invalid",
        phoneNumber: remoteCall.to_number,
      });
      socket.ws.terminate();
    } finally {
      lookup.mockRestore();
    }
  });

  it.each([
    { enabled: true, text: "Calls are recorded.", prefix: "Calls are recorded. " },
    { enabled: true, text: null, prefix: "This call may be recorded. " },
    { enabled: false, text: "Calls are recorded.", prefix: "" },
  ])(
    "applies the organization's disclosure settings: $enabled, $text",
    async ({ enabled, text, prefix }) => {
      const f = await fixture();
      await db
        .update(organizations)
        .set({ recordingDisclosureEnabled: enabled, recordingDisclosureText: text })
        .where(eq(organizations.id, f.orgId));
      const s = await f.connect();
      expect(s.frames[1]).toMatchObject({
        response_id: 0,
        content: `${prefix}Thanks for calling the maintenance line. What can I help you with?`,
        no_interruption_allowed: true,
      });
    },
  );

  it("cancels superseded generation, serializes tool completion, coalesces requests and excludes unspoken output", async () => {
    let firstAborted = false;
    let active = 0;
    let maxActive = 0;
    const f = await fixture({
      respond: async function* (text, signal) {
        active++;
        maxActive = Math.max(maxActive, active);
        try {
          if (text === "first") {
            yield { type: "text", delta: "Unspoken draft" };
            await new Promise<void>((resolve) =>
              signal.addEventListener(
                "abort",
                () => {
                  firstAborted = true;
                  resolve();
                },
                { once: true },
              ),
            );
            yield {
              type: "tool",
              name: "search_documents",
              input: { query: "leak" },
              output: "Committed result",
              isError: false,
            };
            yield { type: "text", delta: "STALE" };
          } else yield { type: "text", delta: "Current response" };
        } finally {
          active--;
        }
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "first" }],
    });
    await eventually(() => s.frames.some((frame) => frame.content === "Unspoken draft"));
    s.send({
      interaction_type: "response_required",
      response_id: 2,
      transcript: [{ role: "user", content: "second" }],
    });
    s.send({
      interaction_type: "response_required",
      response_id: 3,
      transcript: [{ role: "user", content: "third" }],
    });
    await s.final(3);
    expect(firstAborted).toBe(true);
    expect(maxActive).toBe(1);
    expect(s.frames.some((frame) => frame.content === "STALE")).toBe(false);
    expect(f.contexts.at(-1)?.priorTurns).toEqual([]);
    expect(f.contexts.at(-1)?.priorToolTurns).toEqual([
      expect.objectContaining({ toolName: "search_documents" }),
    ]);
    const count = f.prompts.length;
    s.send({ interaction_type: "response_required", response_id: 3, transcript: [] });
    s.send({ interaction_type: "response_required", response_id: 1, transcript: [] });
    await sleep(30);
    expect(f.prompts).toHaveLength(count);
    const row = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!row) throw new Error("Missing call");
    expect(
      (await f.deps.callStore.listTurns(row.id))
        .filter((t) => t.role === "caller")
        .map((t) => t.content),
    ).toEqual(["third"]);
  });

  it("uses authoritative spoken history on reconnect and reminders without appending caller turns twice", async () => {
    const f = await fixture();
    expect((await f.webhook("call_started")).status).toBe(204);
    const s = await f.connect();
    expect(s.frames[1]?.content).toContain("maintenance line");
    expect(s.frames[1]?.no_interruption_allowed).toBe(true);
    await expect(f.connect()).rejects.toThrow("HTTP 409");
    const transcript = [
      { role: "user", content: "My sink leaks" },
      { role: "agent", content: "This call may be recorded. I can" },
    ];
    s.send({ interaction_type: "update_only", transcript, turntaking: "user_turn" });
    const row = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!row) throw new Error("Missing call");
    await eventually(
      async () =>
        (await f.deps.callStore.listTurns(row.id)).filter(
          (t) => t.role === "caller" || t.role === "agent",
        ).length === 2,
    );
    s.ws.close();
    await new Promise<void>((resolve) => s.ws.once("close", resolve));
    await sleep(30);
    const next = await f.connect();
    expect(next.frames[1]?.content).toBe("");
    next.send({ interaction_type: "reminder_required", response_id: 2, transcript });
    await next.final(2);
    expect(f.prompts[0]).toContain("gone quiet");
    expect(f.contexts[0]?.priorTurns.map((t) => t.content)).toEqual([
      "My sink leaks",
      "This call may be recorded. I can",
    ]);
    expect(
      (await f.deps.callStore.listTurns(row.id)).filter((t) => t.role === "caller"),
    ).toHaveLength(1);
  });

  it.each([
    ["no tool", false],
    ["a tool", true],
  ] as const)(
    "says nothing before an answer that starts 2.7 s after a turn with %s",
    async (_label, withTool) => {
      const f = await fixture({
        respond: async function* () {
          if (withTool)
            yield { type: "tool_start", names: ["search_documents"], emergencyWorkflow: false };
          await sleep(1300);
          if (withTool)
            yield {
              type: "tool",
              name: "search_documents",
              input: {},
              output: "Found it.",
              isError: false,
            };
          await sleep(1400);
          yield { type: "text", delta: "Here is the answer." };
        },
      });
      const s = await f.connect();
      s.send({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: "What are the hours?" }],
      });
      await eventually(
        () => s.frames.some((frame) => frame.response_id === 1 && frame.content_complete === true),
        500,
      );
      expect(
        s.frames.filter((frame) => frame.response_id === 1).map((frame) => frame.content),
      ).toEqual(["Here is the answer.", ""]);
    },
    10_000,
  );

  it("speaks no acknowledgement before a tool runs", async () => {
    const events: string[] = [];
    const f = await fixture({
      respond: async function* () {
        yield { type: "tool_start", names: ["search_documents"], emergencyWorkflow: false };
        events.push("executed");
        await sleep(30);
        yield {
          type: "tool",
          name: "search_documents",
          input: {},
          output: "Found it.",
          isError: false,
        };
        await sleep(30);
        yield { type: "text", delta: "Here is the answer." };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "What are the hours?" }],
    });
    await s.final(1);
    expect(events).toEqual(["executed"]);
    expect(
      s.frames.filter((frame) => frame.response_id === 1).map((frame) => frame.content),
    ).toEqual(["Here is the answer.", ""]);
  });

  it.each(["end_call", "escalate_emergency", "unclassified_tool"])(
    "does not acknowledge a later lookup after the first tool is %s",
    async (name) => {
      const f = await fixture({
        respond: async function* () {
          yield { type: "tool_start", names: [name], emergencyWorkflow: false };
          yield { type: "tool_start", names: ["search_documents"], emergencyWorkflow: false };
          yield { type: "text", delta: "Done." };
        },
      });
      const s = await f.connect();
      s.send({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: "Help me." }],
      });
      await s.final(1);
      expect(
        s.frames.filter((frame) => frame.response_id === 1).map((frame) => frame.content),
      ).toEqual(["Done.", ""]);
    },
  );

  it("covers a stall with at most two different hold phrases, the second a full wait after the first", async () => {
    expect([FIRST_HOLD_PHRASE_MS, SECOND_HOLD_PHRASE_MS]).toEqual([5000, 5000]);
    const f = await fixture({
      firstHoldPhraseMs: 60,
      secondHoldPhraseMs: 120,
      respond: async function* () {
        await sleep(900);
        yield { type: "text", delta: "Here you go." };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "How much is a two bedroom?" }],
    });
    await s.final(1);
    expect(
      s.frames.filter((frame) => frame.response_id === 1).map((frame) => frame.content),
    ).toEqual(["One moment. ", "Still working on that. ", "Here you go.", ""]);
    const sent = f.logs
      .map((line) => JSON.parse(line))
      .filter((record) => record.responseId === 1 && record.msg === "server phrase sent");
    expect(sent.map((record) => record.kind)).toEqual(["filler", "stillWorking"]);
    const [first, second] = sent.map((record) => record.atMs as number);
    expect(first ?? 0).toBeGreaterThanOrEqual(55);
    expect((second ?? 0) - (first ?? 0)).toBeGreaterThanOrEqual(115);
    expect((second ?? 0) - (first ?? 0)).toBeLessThan(155);
  });

  it("says no hold phrase once answer text has started, however long the rest takes", async () => {
    const f = await fixture({
      firstHoldPhraseMs: 20,
      secondHoldPhraseMs: 60,
      respond: async function* () {
        await sleep(50);
        yield { type: "text", delta: "Part one. " };
        await sleep(400);
        yield { type: "text", delta: "Part two." };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "How much is a two bedroom?" }],
    });
    await s.final(1);
    expect(
      s.frames.filter((frame) => frame.response_id === 1).map((frame) => frame.content),
    ).toEqual(["One moment. ", "Part one. ", "Part two.", ""]);
  });

  it("says no hold phrase after the caller starts talking again", async () => {
    const f = await fixture({
      firstHoldPhraseMs: 20,
      secondHoldPhraseMs: 120,
      respond: async function* () {
        await sleep(600);
        yield { type: "text", delta: "Done." };
      },
    });
    const s = await f.connect();
    const transcript = [{ role: "user", content: "How much is a two bedroom?" }];
    s.send({ interaction_type: "response_required", response_id: 1, transcript });
    await eventually(() => s.frames.some((frame) => frame.content === "One moment. "));
    s.send({
      interaction_type: "update_only",
      transcript: [{ role: "user", content: "How much is a two bedroom? And a" }],
    });
    await s.final(1);
    expect(
      s.frames.filter((frame) => frame.response_id === 1).map((frame) => frame.content),
    ).toEqual(["One moment. ", "Done.", ""]);
  });

  it("keeps the hold phrases when Retell only reformats what the caller already said", async () => {
    const f = await fixture({
      firstHoldPhraseMs: 20,
      secondHoldPhraseMs: 120,
      respond: async function* () {
        await sleep(600);
        yield { type: "text", delta: "Done." };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "is a two bedroom 1850" }],
    });
    await eventually(() => s.frames.some((frame) => frame.content === "One moment. "));
    s.send({
      interaction_type: "update_only",
      transcript: [{ role: "user", content: "Is a two-bedroom 1,850?" }],
    });
    s.send({
      interaction_type: "update_only",
      transcript: [{ role: "user", content: "Is a Two Bedroom $1,850?" }],
    });
    await s.final(1);
    expect(
      s.frames.filter((frame) => frame.response_id === 1).map((frame) => frame.content),
    ).toEqual(["One moment. ", "Still working on that. ", "Done.", ""]);
  });

  it("says no hold phrase in a reminder, even after a tool result", async () => {
    const f = await fixture({
      firstHoldPhraseMs: 10,
      secondHoldPhraseMs: 10,
      respond: async function* (text) {
        if (text.includes("gone quiet"))
          yield {
            type: "tool",
            name: "get_property_facts",
            input: {},
            output: "Facts.",
            isError: false,
          };
        await sleep(300);
        yield { type: "text", delta: "Are you still there?" };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "reminder_required",
      response_id: 1,
      transcript: [{ role: "user", content: "What are the office hours?" }],
    });
    await s.final(1);
    const kinds = f.logs
      .map((line) => JSON.parse(line))
      .filter((record) => record.responseId === 1 && record.msg === "server phrase sent")
      .map((record) => record.kind);
    expect(kinds).toEqual([]);
    expect(
      s.frames.filter((frame) => frame.response_id === 1).map((frame) => frame.content),
    ).toEqual(["Are you still there?", ""]);
  });

  it.each([
    ["the first property emergency", "property", false, ["I'm treating this as an emergency. "]],
    ["a property emergency already logged", "property", true, []],
    ["a life-safety emergency", "smoke", false, []],
  ] as const)(
    "speaks a true acknowledgement, and no hold phrase, once the model starts %s",
    async (_label, emergencyType, emergencyLogged, acknowledgement) => {
      const f = await fixture({
        firstHoldPhraseMs: 40,
        secondHoldPhraseMs: 40,
        respond: async function* () {
          yield { type: "tool_start", names: ["escalate_emergency"], emergencyWorkflow: false };
          await sleep(20);
          yield { type: "emergency_classified", emergencyType, emergencyLogged };
          await sleep(120);
          yield {
            type: "tool",
            name: "escalate_emergency",
            input: { emergency_type: emergencyType },
            output: "Emergency work order logged.",
            isError: false,
          };
          yield { type: "text", delta: "What number should the office call you back on?" };
        },
      });
      const s = await f.connect();
      s.send({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: "Yes. All three." }],
      });
      await s.final(1);
      const contents = s.frames
        .filter((frame) => frame.response_id === 1)
        .map((frame) => String(frame.content))
        .filter(Boolean);
      expect(contents.slice(0, acknowledgement.length + 1)).toEqual([
        ...acknowledgement,
        "What number should the office call you back on?",
      ]);
      expect(contents.join("").split("treating this as an emergency").length - 1).toBe(
        acknowledgement.length,
      );
      const phrases = f.logs
        .map((line) => JSON.parse(line))
        .filter((record) => record.responseId === 1 && record.msg === "server phrase sent")
        .map((record) => record.kind);
      expect(phrases).toEqual(acknowledgement.length ? ["emergency"] : []);
    },
  );

  it("speaks the emergency sentence first when the tool starts before the hold phrase is due and its type streams in after", async () => {
    const f = await fixture({
      firstHoldPhraseMs: 60,
      secondHoldPhraseMs: 60,
      respond: async function* () {
        await sleep(40);
        yield { type: "tool_start", names: ["escalate_emergency"], emergencyWorkflow: false };
        await sleep(80);
        yield { type: "emergency_classified", emergencyType: "property", emergencyLogged: false };
        await sleep(40);
        yield {
          type: "tool",
          name: "escalate_emergency",
          input: { emergency_type: "property" },
          output: "Emergency work order logged.",
          isError: false,
        };
        yield { type: "text", delta: "What number should the office call you back on?" };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "Yes. All three." }],
    });
    await s.final(1);
    const contents = s.frames
      .filter((frame) => frame.response_id === 1)
      .map((frame) => String(frame.content))
      .filter(Boolean);
    expect(contents).toEqual([
      "I'm treating this as an emergency. ",
      "What number should the office call you back on?",
    ]);
    const phrases = f.logs
      .map((line) => JSON.parse(line))
      .filter((record) => record.responseId === 1 && record.msg === "server phrase sent")
      .map((record) => record.kind);
    expect(phrases).toEqual(["emergency"]);
  });

  describe("the fire safety sentence", () => {
    const SPARKS = "The outlet in my kitchen is sparking and there is a burning smell.";
    const SPOKEN_NOTICE = "If you see flames or smoke, leave and call nine one one.";
    const emergencyTurn = (emergencyType: string) =>
      async function* (): AsyncGenerator<AgentEvent> {
        yield { type: "tool_start", names: ["escalate_emergency"], emergencyWorkflow: false };
        await sleep(20);
        yield { type: "emergency_classified", emergencyType, emergencyLogged: false };
        await sleep(40);
        yield {
          type: "tool",
          name: "escalate_emergency",
          input: { emergency_type: emergencyType },
          output: "Emergency work order logged.",
          isError: false,
        };
        yield { type: "text", delta: "What number should the office call you back on?" };
      };
    const heard = async (
      options: {
        emergencyType?: string;
        caller?: string;
        setting?: { fireSafetyNoticeEnabled?: boolean; fireSafetyNoticeText?: string | null };
      } = {},
    ) => {
      const f = await fixture({
        firstHoldPhraseMs: 2000,
        secondHoldPhraseMs: 2000,
        respond: emergencyTurn(options.emergencyType ?? "property"),
      });
      if (options.setting)
        await db.update(properties).set(options.setting).where(eq(properties.id, f.propertyId));
      const s = await f.connect();
      s.send({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: options.caller ?? SPARKS }],
      });
      await s.final(1);
      const contents = s.frames
        .filter((frame) => frame.response_id === 1)
        .map((frame) => String(frame.content))
        .filter(Boolean);
      const phrases = f.logs
        .map((line) => JSON.parse(line))
        .filter((record) => record.responseId === 1 && record.msg === "server phrase sent")
        .map((record) => record.kind);
      return { contents, phrases, acknowledgements: f.acknowledgements, f, s };
    };

    it("follows the emergency sentence once on sparks with a burning smell", async () => {
      const { contents, phrases, acknowledgements } = await heard();
      expect(contents).toEqual([
        `${EMERGENCY_ACKNOWLEDGEMENT} `,
        `${SPOKEN_NOTICE} `,
        "What number should the office call you back on?",
      ]);
      expect(contents.join("").split("call nine one one").length - 1).toBe(1);
      expect(contents.join("")).not.toMatch(/\d/);
      expect(phrases).toEqual(["emergency", "fireSafety"]);
      expect(acknowledgements).toEqual([`${EMERGENCY_ACKNOWLEDGEMENT} ${FIRE_SAFETY_NOTICE}`]);
    });

    it("is not said for a burst pipe", async () => {
      const { contents, phrases, acknowledgements } = await heard({
        caller: "A pipe burst under my sink and water is pouring everywhere.",
      });
      expect(contents).toEqual([
        `${EMERGENCY_ACKNOWLEDGEMENT} `,
        "What number should the office call you back on?",
      ]);
      expect(phrases).toEqual(["emergency"]);
      expect(acknowledgements).toEqual([EMERGENCY_ACKNOWLEDGEMENT]);
    });

    it("is not said when the property turned it off", async () => {
      const { contents, phrases } = await heard({ setting: { fireSafetyNoticeEnabled: false } });
      expect(contents).toEqual([
        `${EMERGENCY_ACKNOWLEDGEMENT} `,
        "What number should the office call you back on?",
      ]);
      expect(phrases).toEqual(["emergency"]);
    });

    it("says the property's own wording exactly, with the emergency number in words", async () => {
      const wording = "If there is any smoke, get out now and call 911.";
      const { contents, acknowledgements } = await heard({
        setting: { fireSafetyNoticeText: wording },
      });
      expect(contents.slice(0, 2)).toEqual([
        `${EMERGENCY_ACKNOWLEDGEMENT} `,
        "If there is any smoke, get out now and call nine one one. ",
      ]);
      expect(contents.join("")).not.toContain(SPOKEN_NOTICE);
      expect(contents.join("")).not.toMatch(/\d/);
      expect(acknowledgements).toEqual([`${EMERGENCY_ACKNOWLEDGEMENT} ${wording}`]);
    });

    it.each([
      ["the default wording", null, FIRE_SAFETY_NOTICE, SPOKEN_NOTICE],
      [
        "a property's own wording",
        "If there is any smoke, get out now and call 9-1-1.",
        "If there is any smoke, get out now and call 9-1-1.",
        "If there is any smoke, get out now and call nine one one.",
      ],
    ] as const)(
      "keeps the digits for %s in the stored transcript and the model history",
      async (_label, custom, written, spoken) => {
        const { contents, acknowledgements, f, s } = await heard({
          setting: { fireSafetyNoticeText: custom },
        });
        expect(contents[1]).toBe(`${spoken} `);
        expect(acknowledgements).toEqual([`${EMERGENCY_ACKNOWLEDGEMENT} ${written}`]);
        const echoed = `${EMERGENCY_ACKNOWLEDGEMENT} ${spoken} What number should the office call you back on?`;
        const transcript = [
          { role: "user", content: SPARKS },
          { role: "agent", content: echoed },
          { role: "user", content: "It is 843 555 0104." },
        ] as const;
        s.send({ interaction_type: "response_required", response_id: 2, transcript });
        await s.final(2);
        const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
        if (!call) throw new Error("missing call");
        const stored = async () =>
          (await f.deps.callStore.listTurns(call.id))
            .filter((turn) => turn.role === "agent")
            .map((turn) => turn.content);
        const expected = echoed.replace(spoken, written);
        await eventually(async () => (await stored()).includes(expected));
        expect((await stored()).join(" ")).not.toContain("nine one one");
        expect(f.contexts.at(-1)?.retellTranscript?.[1]?.content).toBe(expected);
        f.setRemote({
          call_status: "ended",
          end_timestamp: Date.now(),
          transcript_object: [
            ...transcript,
            { role: "agent", content: "The office will call you back. Goodbye." },
          ],
        });
        expect((await f.webhook("call_ended")).status).toBe(204);
        expect(await stored()).toEqual([expected, "The office will call you back. Goodbye."]);
      },
    );

    it("leaves a life-safety emergency unchanged", async () => {
      const { contents, phrases } = await heard({ emergencyType: "fire" });
      expect(contents.join("")).not.toContain(EMERGENCY_ACKNOWLEDGEMENT);
      expect(contents.join("")).not.toContain(FIRE_SAFETY_NOTICE);
      expect(phrases).toEqual([]);
    });

    it("is not repeated on a second emergency in the same call", async () => {
      const f = await fixture({
        firstHoldPhraseMs: 2000,
        secondHoldPhraseMs: 2000,
        respond: emergencyTurn("property"),
      });
      const s = await f.connect();
      s.send({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: SPARKS }],
      });
      await s.final(1);
      s.send({
        interaction_type: "response_required",
        response_id: 2,
        transcript: [
          { role: "user", content: SPARKS },
          {
            role: "agent",
            content: `${EMERGENCY_ACKNOWLEDGEMENT} ${SPOKEN_NOTICE} What number should the office call you back on?`,
          },
          { role: "user", content: "Now the panel in the hall is smoking too." },
        ],
      });
      await s.final(2);
      const said = s.frames
        .filter((frame) => frame.response_id === 1 || frame.response_id === 2)
        .map((frame) => String(frame.content ?? ""))
        .join("");
      expect(said.split(SPOKEN_NOTICE).length - 1).toBe(1);
      const phrases = f.logs
        .map((line) => JSON.parse(line))
        .filter((record) => record.msg === "server phrase sent")
        .map((record) => record.kind);
      expect(phrases.filter((kind) => kind === "fireSafety")).toEqual(["fireSafety"]);
    });
  });

  it.each([
    ["at 6.2 s, after the 5 s hold phrase", 5500, ["One moment. "]],
    ["at 3.2 s, with no hold phrase", 2500, []],
  ] as const)(
    "replays the staging leak turn: the emergency sentence is said once when the answer starts %s",
    async (_label, escalateMs, before) => {
      const f = await fixture({
        idleTimeoutMs: 20_000,
        respond: async function* () {
          await sleep(escalateMs);
          yield { type: "tool_start", names: ["escalate_emergency"], emergencyWorkflow: false };
          yield {
            type: "emergency_classified",
            emergencyType: "property",
            emergencyLogged: false,
          };
          await sleep(300);
          yield {
            type: "tool",
            name: "escalate_emergency",
            input: { emergency_type: "property" },
            output: "Emergency work order logged.",
            isError: false,
          };
          await sleep(400);
          yield { type: "text", delta: "What number should the office call you back on?" };
        },
      });
      const s = await f.connect();
      s.send({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [
          { role: "user", content: "My kitchen is leaking and there is water on the floor." },
        ],
      });
      await eventually(
        () => s.frames.some((frame) => frame.response_id === 1 && frame.content_complete === true),
        1000,
      );
      const contents = s.frames
        .filter((frame) => frame.response_id === 1)
        .map((frame) => String(frame.content))
        .filter(Boolean);
      expect(contents).toEqual([
        ...before,
        `${EMERGENCY_ACKNOWLEDGEMENT} `,
        "What number should the office call you back on?",
      ]);
      expect(f.acknowledgements).toEqual([EMERGENCY_ACKNOWLEDGEMENT]);
    },
    15_000,
  );

  it("follows a hold phrase with the emergency sentence and the fire safety sentence", async () => {
    const f = await fixture({
      firstHoldPhraseMs: 20,
      secondHoldPhraseMs: 5000,
      respond: async function* () {
        await sleep(80);
        yield { type: "tool_start", names: ["escalate_emergency"], emergencyWorkflow: false };
        yield { type: "emergency_classified", emergencyType: "property", emergencyLogged: false };
        yield { type: "text", delta: "What number should the office call you back on?" };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [
        {
          role: "user",
          content: "The outlet in my kitchen is sparking and there is a burning smell.",
        },
      ],
    });
    await s.final(1);
    const contents = s.frames
      .filter((frame) => frame.response_id === 1)
      .map((frame) => String(frame.content))
      .filter(Boolean);
    expect(contents).toEqual([
      "One moment. ",
      `${EMERGENCY_ACKNOWLEDGEMENT} `,
      "If you see flames or smoke, leave and call nine one one. ",
      "What number should the office call you back on?",
    ]);
  });

  it("does not insert the emergency sentence after answer text has started", async () => {
    const f = await fixture({
      respond: async function* () {
        yield { type: "text", delta: "I am sorry to hear that." };
        yield { type: "tool_start", names: ["escalate_emergency"], emergencyWorkflow: false };
        yield { type: "emergency_classified", emergencyType: "property", emergencyLogged: false };
        yield { type: "text", delta: " What number should the office call you back on?" };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "Water is pouring through my kitchen ceiling." }],
    });
    await s.final(1);
    const said = s.frames
      .filter((frame) => frame.response_id === 1)
      .map((frame) => String(frame.content))
      .join("");
    expect(said).not.toContain(EMERGENCY_ACKNOWLEDGEMENT);
  });

  it("says no time-based phrase on the opening turn once the model starts the emergency tool", async () => {
    const f = await fixture({
      firstHoldPhraseMs: 20,
      secondHoldPhraseMs: 20,
      respond: async function* () {
        yield { type: "tool_start", names: ["escalate_emergency"], emergencyWorkflow: false };
        await sleep(80);
        yield {
          type: "tool",
          name: "escalate_emergency",
          input: { emergency_type: "gas" },
          output: "Emergency logged.",
          isError: false,
        };
        yield { type: "end_call", reason: "emergency", handoffData: { emergencyType: "gas" } };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "I smell gas in the hallway." }],
    });
    await s.final(1);
    const contents = s.frames
      .filter((frame) => frame.response_id === 1)
      .map((frame) => String(frame.content));
    expect(contents).toEqual([
      expect.stringMatching(/^Leave the area and call nine one one now\./),
    ]);
  });

  it("speaks the person-in-danger closing with the emergency number in words", async () => {
    const f = await fixture({
      respond: async function* () {
        yield { type: "tool_start", names: ["escalate_emergency"], emergencyWorkflow: false };
        yield {
          type: "tool",
          name: "escalate_emergency",
          input: { emergency_type: "person_in_danger" },
          output: "Emergency logged.",
          isError: false,
        };
        yield {
          type: "end_call",
          reason: "emergency",
          handoffData: { emergencyType: "person_in_danger" },
        };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "Someone is threatening my neighbor." }],
    });
    await s.final(1);
    const contents = s.frames
      .filter((frame) => frame.response_id === 1)
      .map((frame) => String(frame.content));
    expect(contents).toEqual([
      "Call nine one one now. If anyone there is a danger to you, get to a safe place. Your emergency has been logged. Goodbye.",
    ]);
  });

  it("puts a space between the model's own sentence and the emergency closing", async () => {
    const f = await fixture({
      respond: async function* () {
        yield { type: "text", delta: "Don't use any switches or flames." };
        yield {
          type: "tool",
          name: "escalate_emergency",
          input: { emergency_type: "gas" },
          output: "Emergency logged.",
          isError: false,
        };
        yield { type: "end_call", reason: "emergency", handoffData: { emergencyType: "gas" } };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "I smell gas in the hallway." }],
    });
    await s.final(1);
    const contents = s.frames
      .filter((frame) => frame.response_id === 1)
      .map((frame) => String(frame.content));
    expect(contents).toEqual([
      "Don't use any switches or flames.",
      expect.stringMatching(/^ Leave the area and call nine one one now\./),
    ]);
  });

  it("says no hold phrase on a turn answered before the first hold time, with or without a tool", async () => {
    const f = await fixture({
      firstHoldPhraseMs: 1000,
      respond: async function* (text, signal) {
        if (text === "fast") {
          yield { type: "text", delta: "Quick answer." };
          return;
        }
        if (text === "late tool") await sleep(60);
        if (text === "farewell") {
          yield {
            type: "tool",
            name: "end_call",
            input: { reason: "resolved" },
            output: "Say the farewell.",
            isError: false,
          };
        } else if (text !== "thinking") {
          yield {
            type: "tool",
            name: "search_documents",
            input: { query: "x" },
            output: "No matching documents.",
            isError: false,
          };
        }
        await sleep(text === "stale" ? 60 : 90);
        if (!signal.aborted) yield { type: "text", delta: "Thanks for waiting." };
      },
    });
    const s = await f.connect();
    const ask = (response_id: number, content: string) =>
      s.send({
        interaction_type: "response_required",
        response_id,
        transcript: [{ role: "user", content }],
      });
    const contents = (id: number) =>
      s.frames.filter((frame) => frame.response_id === id).map((frame) => frame.content);
    ask(1, "slow");
    await s.final(1);
    expect(contents(1)).toEqual(["Thanks for waiting.", ""]);
    const sent = f.logs
      .map((line) => JSON.parse(line))
      .filter((record) => record.responseId === 1 && typeof record.atMs === "number");
    expect(sent.map((record) => [record.msg, record.kind])).toEqual([
      ["turn context ready", undefined],
      ["first answer chunk sent", undefined],
      ["response completed", undefined],
    ]);
    expect(sent.map((record) => record.atMs)).toEqual(
      [...sent.map((record) => record.atMs)].sort((a, b) => a - b),
    );
    expect(sent.at(-1)).toMatchObject({ chunks: 1, transfer: false, endCall: false });
    ask(2, "thinking");
    await s.final(2);
    expect(contents(2)).toEqual(["Thanks for waiting.", ""]);
    ask(3, "fast");
    await s.final(3);
    expect(contents(3)).toEqual(["Quick answer.", ""]);
    ask(4, "stale");
    await sleep(10);
    ask(5, "fast");
    await s.final(5);
    await sleep(60);
    expect(contents(4)).toEqual([]);
    ask(6, "farewell");
    await s.final(6);
    expect(contents(6)).toEqual(["Thanks for waiting.", ""]);
    ask(7, "late tool");
    await s.final(7);
    expect(contents(7)).toEqual(["Thanks for waiting.", ""]);
  });

  it("covers a stall once, follows up once after a long gap and never talks over an answer", async () => {
    const f = await fixture({
      firstHoldPhraseMs: 300,
      secondHoldPhraseMs: 300,
      respond: async function* (text, signal) {
        if (text === "slow thought") {
          await sleep(500);
        } else if (text === "very slow") {
          await sleep(1200);
        } else if (text === "answer first") {
          await sleep(150);
          yield { type: "text", delta: "Part one." };
          await sleep(500);
        } else if (text === "lookup" || text.startsWith("[The caller has gone quiet")) {
          yield { type: "tool_start", names: ["search_documents"], emergencyWorkflow: false };
          await sleep(700);
        }
        if (!signal.aborted) yield { type: "text", delta: "Done." };
      },
    });
    const s = await f.connect();
    const contents = async (response_id: number, content: string) => {
      s.send({
        interaction_type: "response_required",
        response_id,
        transcript: [{ role: "user", content }],
      });
      await s.final(response_id);
      return s.frames
        .filter((frame) => frame.response_id === response_id)
        .map((frame) => frame.content);
    };
    expect(await contents(1, "slow thought")).toEqual(["One moment. ", "Done.", ""]);
    expect(await contents(2, "very slow")).toEqual([
      "One moment. ",
      "Still working on that. ",
      "Done.",
      "",
    ]);
    expect(await contents(3, "answer first")).toEqual(["Part one.", "Done.", ""]);
    expect(await contents(4, "lookup")).toEqual([
      "One moment. ",
      "Still working on that. ",
      "Done.",
      "",
    ]);
    s.send({
      interaction_type: "reminder_required",
      response_id: 5,
      transcript: [{ role: "user", content: "slow thought" }],
    });
    await s.final(5);
    expect(
      s.frames.filter((frame) => frame.response_id === 5).map((frame) => frame.content),
    ).toEqual(["Done.", ""]);
  });

  it("says no second hold phrase once the answer has started after the first", async () => {
    const f = await fixture({
      firstHoldPhraseMs: 300,
      secondHoldPhraseMs: 300,
      respond: async function* (_text, signal) {
        await sleep(400);
        yield { type: "text", delta: "Part one." };
        await sleep(700);
        if (!signal.aborted) yield { type: "text", delta: " Done." };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "slow start" }],
    });
    await s.final(1);
    expect(
      s.frames.filter((frame) => frame.response_id === 1).map((frame) => frame.content),
    ).toEqual(["One moment. ", "Part one.", " Done.", ""]);
  });

  it("judges a response with several tools by its first tool: a lookup ahead of a closing tool keeps the phrases", async () => {
    const f = await fixture({
      firstHoldPhraseMs: 300,
      secondHoldPhraseMs: 300,
      respond: async function* () {
        yield {
          type: "tool_start",
          names: ["search_documents", "end_call"],
          emergencyWorkflow: false,
        };
        await sleep(900);
        yield {
          type: "tool",
          name: "search_documents",
          input: { query: "pets" },
          output: "Cats are allowed.",
          isError: false,
        };
        yield {
          type: "tool",
          name: "end_call",
          input: { reason: "resolved" },
          output: "Say the farewell.",
          isError: false,
        };
        yield { type: "text", delta: "Cats are allowed. Goodbye." };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "Can I have a cat? That's all." }],
    });
    await s.final(1);
    expect(
      s.frames.filter((frame) => frame.response_id === 1).map((frame) => String(frame.content)),
    ).toEqual(["One moment. ", "Still working on that. ", "Cats are allowed. Goodbye.", ""]);
  });

  it("says no time-based phrase once the model starts end_call, but keeps it for a transfer", async () => {
    const f = await fixture({
      firstHoldPhraseMs: 300,
      secondHoldPhraseMs: 300,
      respond: async function* (text) {
        if (text === "That's all, bye") {
          yield { type: "tool_start", names: ["end_call"], emergencyWorkflow: false };
          await sleep(900);
          yield {
            type: "tool",
            name: "end_call",
            input: { reason: "resolved" },
            output: "Say the farewell.",
            isError: false,
          };
          yield { type: "text", delta: "Thanks for calling. Goodbye." };
        } else {
          yield { type: "tool_start", names: ["transfer_department"], emergencyWorkflow: false };
          await sleep(500);
          yield { type: "text", delta: "I can take a message instead." };
        }
      },
    });
    const s = await f.connect();
    const contents = async (response_id: number, content: string) => {
      s.send({
        interaction_type: "response_required",
        response_id,
        transcript: [{ role: "user", content }],
      });
      await s.final(response_id);
      return s.frames
        .filter((frame) => frame.response_id === response_id)
        .map((frame) => String(frame.content));
    };
    expect(await contents(1, "Can you connect me to leasing?")).toEqual([
      "One moment. ",
      "I can take a message instead.",
      "",
    ]);
    expect(await contents(2, "That's all, bye")).toEqual(["Thanks for calling. Goodbye.", ""]);
  });

  it.each([
    { heard: "nothing before the safety closing", leadMs: 0, before: [] },
    {
      heard: "only the hold phrase said before the escalation began",
      leadMs: 400,
      before: ["One moment. "],
    },
  ])("on an opening emergency report, says $heard", async ({ leadMs, before }) => {
    const f = await fixture({
      firstHoldPhraseMs: 300,
      secondHoldPhraseMs: 300,
      respond: async function* () {
        if (leadMs) await sleep(leadMs);
        yield { type: "tool_start", names: ["escalate_emergency"], emergencyWorkflow: false };
        await sleep(900);
        yield {
          type: "tool",
          name: "escalate_emergency",
          input: { emergency_type: "fire" },
          output: "Emergency logged.",
          isError: false,
        };
        yield { type: "end_call", reason: "emergency", handoffData: { emergencyType: "fire" } };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "There is a fire in my kitchen" }],
    });
    await s.final(1);
    expect(
      s.frames.filter((frame) => frame.response_id === 1).map((frame) => frame.content),
    ).toEqual([...before, expect.stringMatching(/^Leave the area and call nine one one/)]);
  });

  it("closes invalid binary frames and bounds a stalled model response", async () => {
    const f = await fixture({
      responseTimeoutMs: 40,
      respond: async function* (_text, signal) {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        yield { type: "text", delta: "late" };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "Hello" }],
    });
    expect((await s.final(1))?.content).toContain("trouble");
    await sleep(20);
    expect(s.frames.some((frame) => frame.content === "late")).toBe(false);
    s.ws.send(Buffer.from("binary"));
    await new Promise<void>((resolve) => s.ws.once("close", resolve));
    await eventually(() => f.adapter.liveSessions() === 0);
    expect(sessionStops(f.logs)).toEqual([
      expect.objectContaining({ level: 40, reason: "invalid_frame" }),
    ]);
  });

  it.each([undefined, "+15550009999"])(
    "uses only an explicitly configured safe emergency destination (%s)",
    async (transfer) => {
      const f = await fixture({
        ...(transfer ? { transfer } : {}),
        respond: async function* () {
          yield {
            type: "end_call",
            reason: "emergency",
            handoffData: {
              emergencyType: "fire",
              callbackNumber: null,
              transfer_number: "+19999999999",
            },
          };
        },
      });
      const s = await f.connect();
      s.send({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: "Fire" }],
      });
      const final = await s.final(1);
      expect(final?.transfer_number).toBe(transfer);
      expect(final?.end_call).toBe(transfer ? undefined : true);
      expect(final?.no_interruption_allowed).toBe(true);
    },
  );

  it("sends end_call for a normal agent handoff and drains cancelled work at shutdown", async () => {
    const f = await fixture({
      respond: async function* () {
        yield { type: "text", delta: "Goodbye." };
        yield { type: "end_call", reason: "resolved", handoffData: { farewell: "Goodbye." } };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "Goodbye" }],
    });
    expect(await s.final(1)).toMatchObject({ end_call: true });
    await f.adapter.drain();
    const local = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!local) throw new Error("missing call");
    const lease = await new SqliteCallLeases(db).acquire(local.id);
    expect(lease).not.toBeNull();
    await lease?.release();
  });

  it("cuts a live call at shutdown, keeps its transcript and leaves it in progress", async () => {
    const f = await fixture({ idleTimeoutMs: 60_000 });
    const s = await f.connect();
    const transcript = [
      { role: "user", content: "My kitchen sink is leaking" },
      { role: "agent", content: "I can help with that." },
    ];
    s.send({ interaction_type: "update_only", transcript });
    await sleep(30);
    await f.adapter.drain();
    await eventually(() => s.ws.readyState !== WebSocket.OPEN);
    const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!call) throw new Error("missing call");
    expect(call.status).toBe("in_progress");
    expect(sessionStops(f.logs)).toEqual([
      expect.objectContaining({ level: 30, reason: "shutdown", callId: call.id }),
    ]);
    expect(
      (await f.deps.callStore.listTurns(call.id)).map(({ role, content }) => [role, content]),
    ).toEqual([
      ["caller", "My kitchen sink is leaking"],
      ["agent", "I can help with that."],
    ]);
  });
});

describe("Retell stray caller turns on a configured line", () => {
  it("re-asks a question that noise cut off instead of answering the noise", async () => {
    const f = await fixture({
      line: (propertyId) => ({
        ...resolveLineSnapshot(undefined, propertyId).revision,
        lineId: "configured",
        revision: 2,
      }),
    });
    const s = await f.connect();
    const opening = [
      { role: "user", content: "I have a maintenance issue. " },
      { role: "agent", content: "Sure, one moment. Thanks. What's going on?" },
      { role: "user", content: "My kitchen sink is leaking. " },
    ];
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [
        ...opening,
        { role: "agent", content: "Got it. How bad is the " },
        { role: "user", content: "(unintelligible audio)" },
      ],
    });
    await s.final(1);
    s.send({
      interaction_type: "response_required",
      response_id: 2,
      transcript: [
        ...opening,
        { role: "agent", content: "Got it. Is it a slow drip, or is water pooling?" },
        { role: "user", content: "Okay." },
      ],
    });
    await s.final(2);
    expect(f.prompts).toEqual([
      "[Only background noise came through while you were speaking, and it cut you off. It is not an answer. Say again, in full, only the sentence it cut off, not what you said before it, and leave out any apology in it. Do not apologize, mention confusion, or say you missed anything.]",
      "Okay.",
    ]);
    expect(f.contexts[0]?.priorTurns.map((turn) => turn.content.trim())).toEqual([
      "I have a maintenance issue.",
      "Sure, one moment. Thanks. What's going on?",
      "My kitchen sink is leaking.",
      "Got it. How bad is the",
    ]);
  });
});

describe("Retell signed lifecycle callbacks", () => {
  it("closes an active call with an invalid snapshot without importing its final transcript", async () => {
    const f = await fixture();
    const s = await f.connect();
    const call = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!call) throw new Error("missing call");
    await f.deps.callStore.syncRetellTranscript(call.id, [{ role: "caller", content: "prior" }]);
    await db.update(calls).set({ sessionConfigSnapshot: "{}" }).where(eq(calls.id, call.id));
    f.setRemote({
      call_status: "ended",
      end_timestamp: Date.now(),
      transcript_object: [{ role: "user", content: "untrusted final" }],
    });
    expect((await f.webhook("call_ended")).status).toBe(204);
    expect((await f.deps.callStore.findById(call.id))?.status).toBe("completed");
    expect(await f.deps.callStore.listTurns(call.id)).toMatchObject([{ content: "prior" }]);
    await eventually(() => s.ws.readyState !== WebSocket.OPEN);
  });
  it("accepts an official SDK signature over raw whitespace and Unicode through HTTP", async () => {
    const f = await fixture();
    const body =
      '{ "event" : "call_started", "call" : { "call_id": "call_test" }, "note": "résident 🛠" }\r\n';
    const signature = await Retell.sign(body, apiKey);
    const headers = { "content-type": "application/json", "x-retell-signature": signature };
    expect(
      (await fetch(`${f.baseUrl}/retell/webhook`, { method: "POST", headers, body })).status,
    ).toBe(204);
    expect(
      (
        await fetch(`${f.baseUrl}/retell/webhook`, {
          method: "POST",
          headers,
          body: JSON.stringify(JSON.parse(body)),
        })
      ).status,
    ).toBe(401);
  });
  it("reconciles known calls after lost callbacks without the Twilio reaper", async () => {
    const f = await fixture();
    expect((await f.webhook("call_started")).status).toBe(204);
    await db.update(calls).set({ updatedAt: new Date(Date.now() - 120_000) });
    f.setRemote({
      call_status: "ended",
      end_timestamp: Date.now(),
      transcript_object: [{ role: "user", content: "The sink leaks" }],
    });
    const stop = new AbortController();
    const worker = f.adapter.run(stop.signal);
    try {
      await eventually(
        async () =>
          (await f.deps.callStore.findByProviderId("retell", remoteCall.call_id))?.status ===
          "completed",
      );
    } finally {
      stop.abort();
      await worker;
    }
  });
  it("keeps an ongoing socket alive when terminal data has not propagated", async () => {
    const f = await fixture();
    const s = await f.connect();
    expect((await f.webhook("call_ended")).status).toBe(503);
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "Still talking" }],
    });
    await s.final(1);
    expect(s.ws.readyState).toBe(WebSocket.OPEN);
  });
  it("rejects missing, forged and expired signatures before lookup", async () => {
    const f = await fixture();
    expect((await f.webhook("call_ended", { key: "wrong" })).status).toBe(401);
    expect((await f.webhook("call_ended", { timestamp: Date.now() - 300_100 })).status).toBe(401);
    expect(
      (await fetch(`${f.baseUrl}/retell/webhook`, { method: "POST", body: "{}" })).status,
    ).toBe(401);
    expect(f.api.getCall).not.toHaveBeenCalled();
  });

  it.each([
    ["call_ended", "call_analyzed"],
    ["call_analyzed", "call_ended"],
  ])("atomically finalizes transcript once for %s then %s", async (first, second) => {
    const f = await fixture();
    await db.insert(webhookEndpoints).values({
      orgId: f.orgId,
      url: "https://hooks.example/calls",
      secret: "test",
      events: ["call.completed"],
    });
    expect((await f.webhook("call_started")).status).toBe(204);
    f.setRemote({
      call_status: "ended",
      end_timestamp: Date.now(),
      duration_ms: 12500,
      transcript_object: [
        { role: "user", content: "The sink leaks" },
        { role: "agent", content: "I logged it." },
      ],
    });
    expect((await f.webhook(first)).status).toBe(204);
    expect((await f.webhook(second)).status).toBe(204);
    expect((await f.webhook(first)).status).toBe(204);
    expect((await f.webhook("call_started")).status).toBe(204);
    const row = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!row) throw new Error("Missing call");
    expect(row).toMatchObject({
      status: "completed",
      triageStatus: "pending",
      durationSeconds: 13,
      propertyId: f.propertyId,
    });
    expect((await f.deps.callStore.listTurns(row.id)).map((t) => t.content)).toEqual([
      "The sink leaks",
      "I logged it.",
    ]);
    expect(await db.select().from(webhookDeliveries)).toHaveLength(1);
    await db.update(calls).set({ triageStatus: "completed" }).where(eq(calls.id, row.id));
    expect((await f.webhook(second)).status).toBe(204);
    expect((await f.deps.callStore.findById(row.id))?.triageStatus).toBe("completed");
  });

  it("fails closed until the authenticated final transcript exists and retries without trusting webhook transcript", async () => {
    const f = await fixture();
    f.setRemote({ call_status: "ended", end_timestamp: Date.now() });
    expect((await f.webhook("call_ended")).status).toBe(503);
    const row = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!row) throw new Error("Missing call");
    expect(row?.status).toBe("in_progress");
    f.setRemote({ transcript_object: [{ role: "user", content: "Verified final transcript" }] });
    expect((await f.webhook("call_analyzed")).status).toBe(204);
    expect((await f.deps.callStore.listTurns(row.id))[0]?.content).toBe(
      "Verified final transcript",
    );
  });

  it("stops a live socket before finalization and rejects binding changes on retries", async () => {
    let aborted = false;
    const f = await fixture({
      respond: async function* (_text, signal) {
        await new Promise<void>((resolve) =>
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          ),
        );
        yield { type: "text", delta: "never spoken" };
      },
    });
    const s = await f.connect();
    s.send({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [{ role: "user", content: "Help" }],
    });
    await eventually(() => f.prompts.length === 1);
    f.setRemote({
      call_status: "ended",
      end_timestamp: Date.now(),
      transcript_object: [{ role: "user", content: "Help" }],
    });
    expect((await f.webhook("call_ended")).status).toBe(204);
    expect(aborted).toBe(true);
    expect(sessionStops(f.logs)).toEqual([
      expect.objectContaining({
        level: 30,
        reason: "finalized",
        callId: await localCallId(f.deps.callStore),
      }),
    ]);
    f.setRemote({ to_number: "+15550009998" });
    expect((await f.webhook("call_analyzed")).status).toBe(503);
  });
});

describe("Retell full Claude/tool/triage path with fake model upstream", () => {
  it.each([false, true])(
    "logs an overflow, confirms the callback, then speaks the complete property closing (reconnect %s)",
    async (reconnect) => {
      let requests = 0;
      const anthropic = {
        messages: {
          stream() {
            requests++;
            const first = requests === 1;
            const ask = requests === 2;
            const message = ask
              ? {
                  content: [
                    { type: "text", text: "What number should the office call you back on?" },
                  ],
                  stop_reason: "end_turn",
                }
              : {
                  content: [
                    {
                      type: "tool_use",
                      id: "emergency",
                      name: "escalate_emergency",
                      input: {
                        summary: "Sink overflowing onto kitchen floor",
                        category: "plumbing",
                        emergency_type: "property",
                        callback_number: first ? null : "+15551234567",
                      },
                    },
                  ],
                  stop_reason: "tool_use",
                };
            return {
              async *[Symbol.asyncIterator]() {
                if (ask)
                  yield {
                    type: "content_block_delta",
                    index: 0,
                    delta: {
                      type: "text_delta",
                      text: "What number should the office call you back on?",
                    },
                  };
              },
              finalMessage: async () => message,
              abort: () => undefined,
            };
          },
        },
      } as unknown as Anthropic;
      const f = await fixture({ anthropic });
      let s = await f.connect();
      s.send({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: "My sink is overflowing" }],
      });
      expect((await s.final(1))?.end_call).toBeUndefined();
      expect(
        s.frames.some(
          (frame) =>
            typeof frame.content === "string" &&
            /nine one one|\b911\b|leave the area/i.test(frame.content),
        ),
      ).toBe(false);
      expect(await db.select().from(workOrders)).toHaveLength(1);
      if (reconnect) {
        s.send({
          interaction_type: "update_only",
          transcript: [
            { role: "user", content: "My sink is overflowing" },
            {
              role: "agent",
              content: "This call may be recorded. What number should the office call you back on?",
            },
          ],
          turntaking: "user_turn",
        });
        const row = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
        if (!row) throw new Error("Missing call");
        await eventually(async () =>
          (await f.deps.callStore.listTurns(row.id)).some((turn) => turn.role === "agent"),
        );
        s.ws.close();
        await new Promise<void>((resolve) => s.ws.once("close", resolve));
        await sleep(30);
        s = await f.connect();
        expect(s.frames[1]?.content).toBe("");
      }
      s.send({
        interaction_type: "response_required",
        response_id: 2,
        transcript: [
          { role: "user", content: "My sink is overflowing" },
          { role: "agent", content: "What number should the office call you back on?" },
          {
            role: "user",
            content: "Call me at plus one five five five one two three four five six seven",
          },
        ],
      });
      expect(await s.final(2)).toMatchObject({
        content:
          "Your emergency has been logged. Someone from the office will call you back right away. Goodbye.",
        content_complete: true,
        no_interruption_allowed: true,
        end_call: true,
      });
      expect(requests).toBe(3);
      const orders = await db.select().from(workOrders);
      expect(orders).toHaveLength(1);
      expect(orders[0]).toMatchObject({ priority: "emergency" });
      expect(orders[0]?.description).toContain("Callback number the caller gave: +15551234567");
      s.send({
        interaction_type: "response_required",
        response_id: 3,
        transcript: [{ role: "user", content: "Hello?" }],
      });
      expect(await s.final(3)).toMatchObject({
        end_call: true,
        content:
          "Your emergency has been logged. Someone from the office will call you back right away. Goodbye.",
      });
      expect(requests).toBe(3);
      expect(await db.select().from(workOrders)).toHaveLength(1);
    },
  );

  it.each(["error", "refusal", "max_tokens", "audit_failure"])(
    "delivers committed emergency intent without a fragile post-tool model request (%s)",
    async (failure) => {
      let modelRequests = 0;
      const anthropic = {
        messages: {
          stream() {
            modelRequests++;
            if (modelRequests > 1 && failure === "error")
              throw new Error("Model unavailable after tool");
            const message =
              modelRequests === 1
                ? {
                    content: [
                      {
                        type: "tool_use",
                        id: "emergency",
                        name: "escalate_emergency",
                        input: {
                          summary: "Fire in the kitchen",
                          category: "safety",
                          emergency_type: "fire",
                          callback_number: null,
                        },
                      },
                    ],
                    stop_reason: "tool_use",
                  }
                : { content: [], stop_reason: failure === "refusal" ? "refusal" : "max_tokens" };
            return {
              async *[Symbol.asyncIterator]() {},
              finalMessage: async () => message,
              abort: () => undefined,
            };
          },
        },
      } as unknown as Anthropic;
      const f = await fixture({ anthropic, transfer: "+15550009999" });
      const s = await f.connect();
      const audit =
        failure === "audit_failure"
          ? vi
              .spyOn(f.deps.callStore, "appendTurn")
              .mockRejectedValueOnce(new Error("Audit write unavailable"))
          : null;
      try {
        s.send({
          interaction_type: "response_required",
          response_id: 1,
          transcript: [{ role: "user", content: "Fire in the kitchen" }],
        });
        expect(await s.final(1)).toMatchObject({
          transfer_number: "+15550009999",
          no_interruption_allowed: true,
        });
        expect(modelRequests).toBe(1);
        const local = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
        expect(local?.handoffReason).toBe("emergency");
        expect(await db.select().from(workOrders)).toHaveLength(1);
        s.send({
          interaction_type: "response_required",
          response_id: 2,
          transcript: [{ role: "user", content: "I interrupted the transfer" }],
        });
        expect(await s.final(2)).toMatchObject({ transfer_number: "+15550009999" });
        expect(modelRequests).toBe(1);
      } finally {
        audit?.mockRestore();
      }
    },
  );
  it("confirms the resident, searches only this property, deduplicates work and finalizes triage", async () => {
    const work = {
      title: "Fix kitchen sink",
      description: "Sink leaks since yesterday",
      category: "plumbing",
      priority: "routine",
      access_notes: null,
    };
    const tool = (id: string, name: string, input: unknown): Anthropic.ContentBlock => ({
      type: "tool_use",
      id,
      name,
      input,
      caller: { type: "direct" },
    });
    const scripts: { content: Anthropic.ContentBlock[]; stop_reason: Anthropic.StopReason }[] = [
      {
        content: [
          tool("lookup", "lookup_resident", { name: "Sam", unit_label: "4B" }),
          tool("search", "search_documents", { query: "sink leaks" }),
          tool("create", "create_work_order", work),
        ],
        stop_reason: "tool_use",
      },
      {
        content: [{ type: "text", text: "Your request is logged.", citations: null }],
        stop_reason: "end_turn",
      },
      {
        content: [
          tool("repeat", "create_work_order", work),
          tool("end", "end_call", { reason: "resolved", farewell: "Goodbye.", summary: null }),
        ],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: "Goodbye.", citations: null }], stop_reason: "end_turn" },
    ];
    const modelRequests: Anthropic.MessageStreamParams[] = [];
    const anthropic = {
      messages: {
        stream(params: Anthropic.MessageStreamParams) {
          modelRequests.push(params);
          const script = scripts.shift();
          if (!script) throw new Error("No fake model script remains");
          return {
            async *[Symbol.asyncIterator]() {
              for (const block of script.content)
                if (block.type === "text")
                  yield {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: block.text },
                  };
            },
            finalMessage: async () => script,
            abort: () => undefined,
          };
        },
      },
    } as unknown as Anthropic;
    const f = await fixture({ anthropic });
    const [unit] = await db
      .insert(units)
      .values({ propertyId: f.propertyId, label: "4B" })
      .returning();
    if (!unit) throw new Error("Missing unit");
    const [resident] = await db
      .insert(residents)
      .values({ orgId: f.orgId, unitId: unit.id, name: "Sam", phone: "+15559999999" })
      .returning();
    if (!resident) throw new Error("Missing resident");
    const policy = await createDocument(db, {
      orgId: f.orgId,
      propertyId: f.propertyId,
      title: "Sink policy",
      kind: "policy",
      content: "The landlord repairs sink leaks. Contact maintenance for all sink leaks.",
    });
    await db.update(documents).set({ isPublic: true }).where(eq(documents.id, policy.id));
    const other = await seedOrg(db, { phoneNumber: "+15551111000" });
    const otherPolicy = await createDocument(db, {
      orgId: other.orgId,
      propertyId: other.propertyId,
      title: "Other organization policy",
      kind: "policy",
      content: "SECRET_OTHER_PROPERTY sink leaks.",
    });
    await db.update(documents).set({ isPublic: true }).where(eq(documents.id, otherPolicy.id));
    const s = await f.connect();
    const transcript = [
      {
        role: "user" as const,
        content: "I am Sam in 4B. My kitchen sink has leaked since yesterday. Please log it.",
      },
    ];
    s.send({ interaction_type: "response_required", response_id: 1, transcript });
    await s.final(1);
    s.send({
      interaction_type: "response_required",
      response_id: 2,
      transcript: [
        ...transcript,
        { role: "agent", content: "Your request is logged." },
        { role: "user", content: "Please make sure it is logged. Goodbye." },
      ],
    });
    expect(await s.final(2)).toMatchObject({ end_call: true });
    const local = await f.deps.callStore.findByProviderId("retell", remoteCall.call_id);
    if (!local) throw new Error("Missing call");
    expect(local.residentId).toBe(resident.id);
    const orderRows = await db.select().from(workOrders).where(eq(workOrders.callId, local.id));
    expect(orderRows).toHaveLength(1);
    expect(orderRows[0]).toMatchObject({
      residentId: resident.id,
      unitId: unit.id,
      propertyId: f.propertyId,
    });
    const persisted = await f.deps.callStore.listTurns(local.id);
    expect(persisted.find((t) => t.toolName === "search_documents")?.content).toContain(
      "landlord repairs sink leaks",
    );
    expect(JSON.stringify(modelRequests)).not.toContain("SECRET_OTHER_PROPERTY");
    expect(JSON.stringify(modelRequests.at(-1))).toContain("confirmed by lookup_resident earlier");
    f.setRemote({
      call_status: "ended",
      end_timestamp: Date.now(),
      duration_ms: 60_000,
      transcript_object: [
        ...transcript,
        { role: "agent", content: "Your request is logged." },
        { role: "user", content: "Please make sure it is logged. Goodbye." },
        { role: "agent", content: "Goodbye." },
      ],
    });
    expect((await f.webhook("call_ended")).status).toBe(204);
    const claimed = await db.transaction((tx) => f.deps.callStore.claimForTriage(tx));
    if (!claimed) throw new Error("Missing triage claim");
    f.deps.triage = {
      run: vi.fn(async () => ({
        category: "plumbing" as const,
        urgency: "routine" as const,
        responsibility: "landlord" as const,
        summary: "Kitchen sink leak",
        recommendedAction: "Repair sink",
        requiresVendor: false,
        vendorTrade: null,
        citations: [],
        confidence: 0.9,
        workOrderTitle: "Repair sink",
        model: "fake-model",
        raw: {},
      })),
    };
    expect(await processTriageForCall(f.deps, claimed.id)).toBe("completed");
    expect((await f.webhook("call_analyzed")).status).toBe(204);
    expect(await db.transaction((tx) => f.deps.callStore.claimForTriage(tx))).toBeNull();
    expect(await db.select().from(workOrders).where(eq(workOrders.callId, local.id))).toHaveLength(
      1,
    );
    expect(await db.select().from(triages).where(eq(triages.callId, local.id))).toHaveLength(1);
    expect((await f.deps.callStore.findById(local.id))?.triageStatus).toBe("completed");
  });
});
