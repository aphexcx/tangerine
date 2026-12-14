import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type Anthropic from "@anthropic-ai/sdk";
import { serve, type WebSocketServerLike } from "@hono/node-server";
import { eq } from "drizzle-orm";
import pino from "pino";
import twilio, { type Twilio } from "twilio";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import type { AgentEvent, VoiceAgent } from "../../src/agent/types.js";
import { CallStore } from "../../src/calls/store.js";
import { createWebChatAdapter } from "../../src/channels/web/adapter.js";
import { createWidgetKey, createWidgetSession } from "../../src/channels/web/store.js";
import { loadConfig } from "../../src/config.js";
import { migrationTags } from "../../src/db/migrate.js";
import { calls, organizations, smsNumbers, smsSuppressions } from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { createMetrics } from "../../src/metrics.js";
import { createRetellAdapter } from "../../src/retell/adapter.js";
import type { RetellCall } from "../../src/retell/client.js";
import { SqliteCallLeases } from "../../src/retell/lease.js";
import { SUSPENDED_TEXT_MESSAGE, SUSPENDED_VOICE_MESSAGE } from "../../src/service-state.js";
import { createSmsAdapter } from "../../src/sms/adapter.js";
import { createTwilioAdapter } from "../../src/telephony/twilio.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const TOKEN = "internal-token-0123456789";
const SOCKET_SECRET = "test_socket_secret_012345678901234567890123";
const ORIGIN = "https://pm.example.com";
const FROM = "+15551234567";
const TO = "+15550001000";

const remoteCall: RetellCall = {
  call_id: "call_1",
  agent_id: "agent_1",
  call_type: "phone_call",
  direction: "inbound",
  from_number: FROM,
  to_number: TO,
  call_status: "ongoing",
  start_timestamp: Date.now(),
};

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawPublicKey = publicKey
  .export({ format: "der", type: "spki" })
  .subarray(12)
  .toString("base64");

function fakeAgent(reply = "Thanks. What is your name and unit?"): VoiceAgent {
  return {
    async *respond(): AsyncIterable<AgentEvent> {
      yield { type: "text", delta: reply };
    },
    interrupted() {},
    noteDtmf() {},
  };
}

async function fakeTelnyx() {
  const sent: { from: string; to: string; text: string }[] = [];
  const server = createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/v2/messages") {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => {
      sent.push(JSON.parse(body) as { from: string; to: string; text: string });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ data: { id: `msg_out_${sent.length}`, to: [{ status: "queued" }] } }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sent };
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function harness(state: "active" | "suspended") {
  const { orgId, propertyId, apiKey } = await seedOrg(db);
  const telnyx = await fakeTelnyx();
  const agent = fakeAgent();
  const create = vi.fn(() => agent);
  const deps: Deps = {
    config: loadConfig({
      NODE_ENV: "test",
      PUBLIC_BASE_URL: "https://tangerine.example.test",
      TANGERINE_DB_PATH: TEST_DATABASE_PATH,
      ANTHROPIC_API_KEY: "test",
      TWILIO_ACCOUNT_SID: "ACtest",
      TWILIO_AUTH_TOKEN: "test",
      TELEPHONY_PROVIDER: "retell",
      RETELL_API_KEY: "account-key",
      RETELL_WEBSOCKET_SECRET: SOCKET_SECRET,
      RETELL_BINDINGS: JSON.stringify([
        { agentId: remoteCall.agent_id, phoneNumber: remoteCall.to_number, propertyId },
      ]),
      SMS_ENABLED: "true",
      TELNYX_API_KEY: "test-key",
      TELNYX_PUBLIC_KEY: rawPublicKey,
      TELNYX_API_BASE_URL: telnyx.url,
      WEB_CHAT_ENABLED: "true",
      INTERNAL_API_TOKEN: TOKEN,
      SERVICE_STATE: state,
    }),
    log: pino({ level: "silent" }),
    db,
    metrics: createMetrics(),
    telemetry: null,
    anthropic: {} as unknown as Anthropic,
    twilio: {} as unknown as Twilio,
    callStore: new CallStore(db),
    voiceAgentFactory: { create },
    triage: { run: vi.fn() },
    pmsRegistry: new Map(),
  };
  const api = { getCall: vi.fn(async () => ({ ...remoteCall })) };
  const retell = createRetellAdapter(deps, { api, leases: new SqliteCallLeases(db) });
  const sms = createSmsAdapter(deps, { retryDelaysMs: [0, 0, 0] });
  const web = createWebChatAdapter(deps);
  const twilioAdapter = createTwilioAdapter(deps);
  const app = createApp(deps);
  retell.mount(app);
  sms.mount(app);
  web.mount(app);
  twilioAdapter.mount(app);

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1_048_576 });
  const server = serve({
    fetch: app.fetch,
    port: 0,
    websocket: { server: wss as WebSocketServerLike },
  });
  if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const widget = await createWidgetKey(db, {
    orgId,
    propertyId,
    allowedOrigins: [ORIGIN],
    branding: {},
  });
  const [number] = await db
    .insert(smsNumbers)
    .values({ orgId, propertyId, e164: TO, provider: "telnyx", messagingProfileId: "profile" })
    .returning();

  cleanup.push(async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    for (const client of wss.clients) client.terminate();
    wss.close();
    await Promise.all([retell.drain(), sms.drain(), twilioAdapter.drain()]);
    await closed;
    await new Promise<void>((resolve) => telnyx.server.close(() => resolve()));
  });

  async function connect() {
    const ws = new WebSocket(
      `${baseUrl.replace("http", "ws")}/retell/llm/${SOCKET_SECRET}/${remoteCall.call_id}`,
    );
    const frames: Record<string, unknown>[] = [];
    ws.on("message", (data) => frames.push(JSON.parse(String(data)) as Record<string, unknown>));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    for (let i = 0; i < 100 && frames.length === 0; i++) await sleep(10);
    return { ws, frames };
  }

  function inboundBody(id: string, text: string): string {
    return JSON.stringify({
      data: {
        event_type: "message.received",
        id: `evt_${id}`,
        occurred_at: new Date().toISOString(),
        payload: {
          id,
          from: { phone_number: FROM },
          to: [{ phone_number: TO }],
          text,
          media: [],
        },
      },
    });
  }

  async function postSms(body: string) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    return app.request("/sms/telnyx/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "telnyx-signature-ed25519": sign(
          null,
          Buffer.from(`${timestamp}|${body}`),
          privateKey,
        ).toString("base64"),
        "telnyx-timestamp": timestamp,
      },
      body,
    });
  }

  async function postTwilio(path: string, params: Record<string, string>) {
    const signature = twilio.getExpectedTwilioSignature(
      "test",
      `https://tangerine.example.test${path}`,
      params,
    );
    return app.request(`http://localhost:3000${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": signature,
      },
      body: new URLSearchParams(params).toString(),
    });
  }

  function widgetRequest(path: string, init: RequestInit = {}, token?: string) {
    const headers = new Headers(init.headers);
    headers.set("x-tangerine-key", widget.key);
    headers.set("origin", ORIGIN);
    if (token) headers.set("authorization", `Bearer ${token}`);
    return app.request(path, { ...init, headers });
  }

  return {
    deps,
    app,
    api,
    web,
    sms,
    create,
    telnyx,
    orgId,
    propertyId,
    apiKey,
    numberId: number?.id ?? "",
    widget,
    connect,
    inboundBody,
    postSms,
    postTwilio,
    widgetRequest,
  };
}

describe("suspended service", () => {
  it("reports configured and invalid line bindings without exposing line data", async () => {
    const h = await harness("active");
    const binding = h.deps.config.RETELL_BINDINGS[0];
    if (!binding) throw new Error("missing binding");
    const { resolveLineSnapshot } = await import("../../src/lines/config.js");
    const revision = {
      ...resolveLineSnapshot(undefined, h.propertyId).revision,
      lineId: "line-test",
      revision: 2,
      name: "Private operator name",
    };
    binding.line = revision;
    expect((await h.app.request("/internal/status")).status).toBe(401);
    const response = await h.app.request("/internal/status", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const body = (await response.json()) as { telephony: { lineBindings: unknown } };
    expect(body.telephony.lineBindings).toEqual([
      { phoneNumber: TO, line: { lineId: "line-test", revision: 2 }, state: "loaded" },
    ]);
    expect(JSON.stringify(body)).not.toContain("Private operator name");
    binding.line = null;
    const invalid = await h.app.request("/internal/status", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const invalidBody = (await invalid.json()) as { telephony: { lineBindings: unknown } };
    expect(invalidBody.telephony.lineBindings).toEqual([
      { phoneNumber: TO, line: null, state: "invalid" },
    ]);
  });

  it("refuses /v1 with the documented body and keeps the operational endpoints working", async () => {
    const h = await harness("suspended");

    const api = await h.app.request("/v1/properties", {
      headers: { authorization: `Bearer ${h.apiKey}` },
    });
    expect(api.status).toBe(503);
    expect(await api.json()).toEqual({
      error: {
        code: "service_suspended",
        message: "This Tangerine is suspended. Update billing to resume.",
      },
    });

    expect(await (await h.app.request("/healthz")).json()).toEqual({ status: "ok" });
    expect((await h.app.request("/readyz")).status).toBe(200);
    expect((await h.app.request("/version")).status).toBe(200);

    const status = await h.app.request("/internal/status", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({
      ready: true,
      bootstrapped: true,
      orgCount: 1,
      schemaVersion: migrationTags().at(-1),
      telephony: {
        provider: "retell",
        bindings: 1,
        lineBindings: [{ phoneNumber: TO, line: null, state: "maintenance" }],
        routingSupported: true,
        expandedWorkflowsSupported: true,
        lineBindingsApplyLive: true,
        previousSocketSecretSupported: true,
        liveCallSessions: null,
      },
      suspended: true,
    });
  });

  it("answers a new Retell call with the static message and ends it", async () => {
    const h = await harness("suspended");
    const { ws, frames } = await h.connect();
    try {
      expect(frames[0]).toMatchObject({
        response_type: "response",
        response_id: 0,
        content: `This call may be recorded. ${SUSPENDED_VOICE_MESSAGE}`,
        content_complete: true,
        end_call: true,
        no_interruption_allowed: true,
      });
      expect(h.create).not.toHaveBeenCalled();
      const [call] = await db.select().from(calls);
      expect(call).toMatchObject({ provider: "retell", providerCallId: remoteCall.call_id });
    } finally {
      ws.terminate();
    }
  });

  it.each([
    { enabled: true, text: "This call is recorded.", prefix: "This call is recorded. " },
    { enabled: false, text: "This call is recorded.", prefix: "" },
  ])(
    "applies disclosure settings to suspended calls: $enabled",
    async ({ enabled, text, prefix }) => {
      const h = await harness("suspended");
      await db
        .update(organizations)
        .set({ recordingDisclosureEnabled: enabled, recordingDisclosureText: text })
        .where(eq(organizations.id, h.orgId));
      const { ws, frames } = await h.connect();
      try {
        expect(frames[0]).toMatchObject({
          content: `${prefix}${SUSPENDED_VOICE_MESSAGE}`,
          no_interruption_allowed: true,
          end_call: true,
        });
      } finally {
        ws.terminate();
      }
    },
  );

  it("allows a long suspended disclosure time to play before closing the socket", async () => {
    const h = await harness("suspended");
    const disclosure = "Recording disclosure. ".repeat(100);
    await db
      .update(organizations)
      .set({ recordingDisclosureText: disclosure })
      .where(eq(organizations.id, h.orgId));
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      const { ws, frames } = await h.connect();
      const content = `${disclosure.trim()} ${SUSPENDED_VOICE_MESSAGE}`;
      expect(frames[0]).toMatchObject({ content, end_call: true });
      expect(timers.mock.calls.some(([, delay]) => delay === 30_000 + content.length * 1000)).toBe(
        true,
      );
      ws.terminate();
    } finally {
      timers.mockRestore();
    }
  });

  it("resumes a reconnecting call that already has speech instead of ending it", async () => {
    const h = await harness("suspended");
    const call = await h.deps.callStore.createRetellInbound({
      orgId: h.orgId,
      propertyId: h.propertyId,
      providerCallId: remoteCall.call_id,
      fromNumber: FROM,
      toNumber: TO,
      startedAt: new Date(),
    });
    await h.deps.callStore.appendTurn(call.id, { role: "caller", content: "My sink leaks." });
    await h.deps.callStore.appendTurn(call.id, {
      role: "agent",
      content: "What is your name and unit?",
    });

    const { ws, frames } = await h.connect();
    try {
      expect(frames[0]).toMatchObject({ response_type: "config" });
      expect(frames.some((frame) => frame.end_call === true)).toBe(false);
      expect(frames.some((frame) => frame.content === SUSPENDED_VOICE_MESSAGE)).toBe(false);

      ws.send(
        JSON.stringify({
          interaction_type: "response_required",
          response_id: 1,
          transcript: [{ role: "user", content: "My sink leaks." }],
        }),
      );
      for (
        let i = 0;
        i < 100 && !frames.some((frame) => frame.response_id === 1 && frame.content_complete);
        i++
      )
        await sleep(10);
      const spoken = frames
        .filter((frame) => frame.response_id === 1 && frame.content_complete === false)
        .map((frame) => frame.content)
        .join("");
      expect(spoken).toBe("Thanks. What is your name and unit?");
      expect(
        frames.some((frame) => frame.response_id === 1 && frame.content_complete === true),
      ).toBe(true);
      expect(h.create).toHaveBeenCalled();
    } finally {
      ws.terminate();
    }
  });

  it("answers a new SMS with the static message and starts no conversation", async () => {
    const h = await harness("suspended");

    const response = await h.postSms(h.inboundBody("msg_suspended", "My sink leaks."));
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(h.telnyx.sent).toHaveLength(1));
    expect(h.telnyx.sent[0]).toMatchObject({ from: TO, to: FROM, text: SUSPENDED_TEXT_MESSAGE });
    expect(await db.select().from(calls)).toHaveLength(0);

    const stop = await h.postSms(h.inboundBody("msg_stop", "STOP"));
    expect(stop.status).toBe(200);
    await vi.waitFor(async () => expect(await db.select().from(smsSuppressions)).toHaveLength(1));
    expect(await db.select().from(calls)).toHaveLength(0);
  });

  it("continues an open SMS conversation while suspended", async () => {
    const h = await harness("suspended");
    const call = await h.deps.callStore.createTextCall({
      orgId: h.orgId,
      propertyId: h.propertyId,
      provider: "telnyx",
      providerCallId: "open-sms",
      channel: "sms",
      smsNumberId: h.numberId,
      fromNumber: FROM,
      toNumber: TO,
      recognition: { tier: "anonymous", reason: "not_recognized" },
    });

    const response = await h.postSms(h.inboundBody("msg_open", "My sink still leaks."));
    expect(response.status).toBe(200);
    await h.sms.service.waitFor(call.id);
    await vi.waitFor(() => expect(h.telnyx.sent.length).toBeGreaterThan(0));
    expect(h.telnyx.sent[0]?.text).toBe("Thanks. What is your name and unit?");
    expect(h.telnyx.sent.some((message) => message.text === SUSPENDED_TEXT_MESSAGE)).toBe(false);
  });

  it("reports not bootstrapped when no organization exists", async () => {
    const h = await harness("active");
    await db.delete(organizations);
    const status = await h.app.request("/internal/status", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ bootstrapped: false, orgCount: 0 });
  });

  it("answers a new direct Twilio call with the static message and refuses the relay", async () => {
    const h = await harness("suspended");
    const params = {
      CallSid: "CA0000000000000000000000000000001",
      From: FROM,
      To: TO,
    };

    const response = await h.postTwilio("/twilio/voice", params);
    expect(response.status).toBe(200);
    const xml = await response.text();
    expect(xml).toContain(`This call may be recorded. ${SUSPENDED_VOICE_MESSAGE}`);
    expect(xml).toContain(SUSPENDED_VOICE_MESSAGE);
    expect(xml).toContain("<Hangup");
    expect(await db.select().from(calls)).toHaveLength(0);

    expect((await h.app.request("/twilio/relay")).status).toBe(503);
  });

  it("honors an explicitly disabled disclosure for suspended Twilio calls", async () => {
    const h = await harness("suspended");
    await db
      .update(organizations)
      .set({ recordingDisclosureEnabled: false })
      .where(eq(organizations.id, h.orgId));
    const response = await h.postTwilio("/twilio/voice", {
      CallSid: "CA0000000000000000000000000000003",
      From: FROM,
      To: TO,
    });
    const xml = await response.text();
    expect(xml).toContain(SUSPENDED_VOICE_MESSAGE);
    expect(xml).not.toContain("This call may be recorded.");
  });

  it("keeps the direct Twilio relay path active when the service is active", async () => {
    const h = await harness("active");
    const response = await h.postTwilio("/twilio/voice", {
      CallSid: "CA0000000000000000000000000000002",
      From: FROM,
      To: TO,
    });
    expect(response.status).toBe(200);
    const xml = await response.text();
    expect(xml).not.toContain(SUSPENDED_VOICE_MESSAGE);
    expect(xml).toContain("<Connect");
    expect(await db.select().from(calls)).toHaveLength(1);
    expect((await h.app.request("/twilio/relay")).status).not.toBe(503);
  });

  it("refuses a new web chat session and leaves an existing conversation running", async () => {
    const h = await harness("suspended");

    const refused = await h.widgetRequest("/widget/v1/sessions", { method: "POST", body: "{}" });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({
      error: { code: "service_suspended", message: SUSPENDED_TEXT_MESSAGE },
    });
    expect(await db.select().from(calls)).toHaveLength(0);

    const call = await h.deps.callStore.createTextCall({
      orgId: h.orgId,
      propertyId: h.propertyId,
      provider: "web",
      providerCallId: "existing-session",
      channel: "web_chat",
      fromNumber: null,
      toNumber: null,
      recognition: { tier: "anonymous", reason: "not_recognized" },
    });
    const session = await createWidgetSession(db, {
      callId: call.id,
      keyId: h.widget.row.id,
      origin: ORIGIN,
      ttlMs: 60 * 60_000,
    });
    const message = await h.widgetRequest(
      `/widget/v1/sessions/${call.id}/messages`,
      { method: "POST", body: JSON.stringify({ text: "My sink leaks." }) },
      session.token,
    );
    expect(message.status).toBe(202);
    await vi.waitFor(() => expect(h.create).toHaveBeenCalled());
    await h.web.service.waitFor(call.id);
    const [stillOpen] = await db.select().from(calls);
    expect(stillOpen?.status).toBe("in_progress");
  });

  it("accepts a new web chat session when the service is active", async () => {
    const h = await harness("active");
    const created = await h.widgetRequest("/widget/v1/sessions", { method: "POST", body: "{}" });
    expect(created.status).toBe(200);
    expect(await db.select().from(calls)).toHaveLength(1);
  });
});
