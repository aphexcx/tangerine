import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type Anthropic from "@anthropic-ai/sdk";
import pino from "pino";
import type { Twilio } from "twilio";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallStore } from "../../src/calls/store.js";
import { createTextChannelAdapters } from "../../src/channels/index.js";
import { loadConfig } from "../../src/config.js";
import { calls, smsNumbers } from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { createMetrics } from "../../src/metrics.js";
import { createRetellAdapter } from "../../src/retell/adapter.js";
import { createRetellClient, type RetellCall } from "../../src/retell/client.js";
import { SqliteCallLeases } from "../../src/retell/lease.js";
import { createSmsAdapter } from "../../src/sms/adapter.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const GATEWAY_SECRET = "gateway-webhook-secret";
const SMS_GATEWAY_SECRET = "sms-gateway-webhook-secret";
const GATEWAY_TOKEN = "gateway-token";
const ACCOUNT_KEY = "account-key";
const SOCKET_SECRET = "test_socket_secret_012345678901234567890123";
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

const servers: Server[] = [];
const drains: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const drain of drains.splice(0)) await drain();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function gatewaySignature(
  body: string,
  timestamp = Math.floor(Date.now() / 1000),
  secret = GATEWAY_SECRET,
): string {
  const mac = createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

function retellSignature(body: string, timestamp = Date.now(), key = ACCOUNT_KEY): string {
  const mac = createHmac("sha256", key).update(body).update(String(timestamp)).digest("hex");
  return `v=${timestamp},d=${mac}`;
}

async function fakeGateway(call: RetellCall) {
  const requests: { url: string; authorization: string | undefined }[] = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url ?? "", authorization: req.headers.authorization });
    if (req.method === "GET" && req.url === `/v2/get-call/${call.call_id}`) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(call));
      return;
    }
    res.writeHead(404).end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

function buildDeps(env: Record<string, string>): Deps {
  return {
    config: loadConfig({
      NODE_ENV: "test",
      PUBLIC_BASE_URL: "https://tangerine.example.test",
      TANGERINE_DB_PATH: TEST_DATABASE_PATH,
      ANTHROPIC_API_KEY: "test",
      TWILIO_ACCOUNT_SID: "ACtest",
      TWILIO_AUTH_TOKEN: "test",
      ...env,
    }),
    log: pino({ level: "silent" }),
    db,
    metrics: createMetrics(),
    telemetry: null,
    anthropic: {} as unknown as Anthropic,
    twilio: {} as unknown as Twilio,
    callStore: new CallStore(db),
    voiceAgentFactory: {
      create: () => {
        throw new Error("voice agent is not used by these tests");
      },
    },
    triage: { run: vi.fn() },
    pmsRegistry: new Map(),
  };
}

async function retellHarness(env: Record<string, string>) {
  const { propertyId } = await seedOrg(db);
  const gateway = await fakeGateway(remoteCall);
  const deps = buildDeps({
    TELEPHONY_PROVIDER: "retell",
    RETELL_WEBSOCKET_SECRET: SOCKET_SECRET,
    RETELL_BINDINGS: JSON.stringify([
      { agentId: remoteCall.agent_id, phoneNumber: remoteCall.to_number, propertyId },
    ]),
    RETELL_BASE_URL: gateway.url,
    ...env,
  });
  const adapter = createRetellAdapter(deps, {
    api: createRetellClient(deps.config),
    leases: new SqliteCallLeases(db),
  });
  const app = createApp(deps);
  adapter.mount(app);
  drains.push(() => adapter.drain());
  const webhook = (body: string, headers: Record<string, string>) =>
    app.request("/retell/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
  return { deps, app, gateway, webhook };
}

const callStarted = JSON.stringify({ event: "call_started", call: { call_id: "call_1" } });

describe("Retell gateway mode", () => {
  it("sends the gateway token to the configured base URL and accepts the gateway signature", async () => {
    const h = await retellHarness({
      RETELL_API_KEY: "",
      RETELL_AUTH_MODE: "gateway",
      RETELL_GATEWAY_TOKEN: GATEWAY_TOKEN,
      WEBHOOK_TRUST_MODE: "gateway",
      RETELL_GATEWAY_WEBHOOK_SECRET: GATEWAY_SECRET,
    });

    const response = await h.webhook(callStarted, {
      "x-tangerine-gateway-signature": gatewaySignature(callStarted),
    });
    expect(response.status).toBe(204);
    expect(h.gateway.requests).toEqual([
      { url: "/v2/get-call/call_1", authorization: `Bearer ${GATEWAY_TOKEN}` },
    ]);
    const [call] = await db.select().from(calls);
    expect(call).toMatchObject({ provider: "retell", providerCallId: "call_1" });
  });

  it("rejects a wrong, expired or provider-signed webhook before any lookup", async () => {
    const h = await retellHarness({
      RETELL_API_KEY: "",
      RETELL_AUTH_MODE: "gateway",
      RETELL_GATEWAY_TOKEN: GATEWAY_TOKEN,
      WEBHOOK_TRUST_MODE: "gateway",
      RETELL_GATEWAY_WEBHOOK_SECRET: GATEWAY_SECRET,
    });

    for (const signature of [
      gatewaySignature(callStarted, Math.floor(Date.now() / 1000), "wrong-secret"),
      gatewaySignature(callStarted, Math.floor(Date.now() / 1000) - 301),
      gatewaySignature(callStarted, Math.floor(Date.now() / 1000) + 600),
      gatewaySignature(callStarted, Math.floor(Date.now() / 1000), SMS_GATEWAY_SECRET),
      retellSignature(callStarted),
      "",
    ]) {
      const response = await h.webhook(callStarted, {
        "x-tangerine-gateway-signature": signature,
      });
      expect(response.status).toBe(401);
    }
    expect(h.gateway.requests).toHaveLength(0);
    expect(await db.select().from(calls)).toHaveLength(0);
  });

  it("keeps account mode on Retell's own signature and the account key", async () => {
    const h = await retellHarness({ RETELL_API_KEY: ACCOUNT_KEY });

    const gatewaySigned = await h.webhook(callStarted, {
      "x-tangerine-gateway-signature": gatewaySignature(callStarted),
    });
    expect(gatewaySigned.status).toBe(401);

    const response = await h.webhook(callStarted, {
      "x-retell-signature": retellSignature(callStarted),
    });
    expect(response.status).toBe(204);
    expect(h.gateway.requests).toEqual([
      { url: "/v2/get-call/call_1", authorization: `Bearer ${ACCOUNT_KEY}` },
    ]);
  });
});

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawPublicKey = publicKey
  .export({ format: "der", type: "spki" })
  .subarray(12)
  .toString("base64");

function inboundBody(id: string): string {
  return JSON.stringify({
    data: {
      event_type: "message.received",
      id: `evt_${id}`,
      occurred_at: new Date().toISOString(),
      payload: {
        id,
        from: { phone_number: FROM },
        to: [{ phone_number: TO }],
        text: "My sink leaks.",
        media: [],
      },
    },
  });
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
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sent };
}

async function smsHarness(env: Record<string, string>) {
  const telnyx = await fakeTelnyx();
  const deps = buildDeps({
    SMS_ENABLED: "true",
    TELNYX_API_KEY: "test-key",
    TELNYX_API_BASE_URL: telnyx.url,
    ...env,
  });
  const sms = createSmsAdapter(deps, { retryDelaysMs: [0, 0, 0] });
  const app = createApp(deps);
  sms.mount(app);
  drains.push(() => sms.drain());
  const { orgId, propertyId } = await seedOrg(db);
  await db
    .insert(smsNumbers)
    .values({ orgId, propertyId, e164: TO, provider: "telnyx", messagingProfileId: "profile" });
  const post = (body: string, headers: Record<string, string>) =>
    app.request("/sms/telnyx/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
  return { deps, app, sms, telnyx, post };
}

describe("Telnyx webhook trust mode", () => {
  it("mounts no SMS adapter without the provider signing key outside gateway mode", () => {
    const sms = { SMS_ENABLED: "true", TELNYX_API_KEY: "test-key" };
    expect(createTextChannelAdapters(buildDeps({ ...sms, TELNYX_PUBLIC_KEY: "" }))).toEqual([]);
    expect(
      createTextChannelAdapters(buildDeps({ ...sms, TELNYX_PUBLIC_KEY: "public-key" })).map(
        (adapter) => adapter.channel,
      ),
    ).toEqual(["sms"]);
  });

  it("mounts no text adapter while both channels are disabled, even with Telnyx credentials", () => {
    const credentials = { TELNYX_API_KEY: "test-key", TELNYX_PUBLIC_KEY: "public-key" };
    expect(
      createTextChannelAdapters(
        buildDeps({ ...credentials, SMS_ENABLED: "false", WEB_CHAT_ENABLED: "false" }),
      ),
    ).toEqual([]);
    expect(
      createTextChannelAdapters(
        buildDeps({ ...credentials, SMS_ENABLED: "true", WEB_CHAT_ENABLED: "true" }),
      ).map((adapter) => adapter.channel),
    ).toEqual(["web_chat", "sms"]);
  });

  it("accepts the gateway HMAC in gateway mode without the provider signing key", async () => {
    const h = await smsHarness({
      TELNYX_PUBLIC_KEY: "",
      WEBHOOK_TRUST_MODE: "gateway",
      RETELL_GATEWAY_WEBHOOK_SECRET: GATEWAY_SECRET,
      SMS_GATEWAY_WEBHOOK_SECRET: SMS_GATEWAY_SECRET,
    });
    expect(createTextChannelAdapters(h.deps).map((adapter) => adapter.channel)).toEqual(["sms"]);
    const body = inboundBody("msg_gateway");

    const rejected = await h.post(body, {
      "x-tangerine-gateway-signature": gatewaySignature(body, undefined, "wrong-secret"),
    });
    expect(rejected.status).toBe(401);
    const retellSecret = await h.post(body, {
      "x-tangerine-gateway-signature": gatewaySignature(body, undefined, GATEWAY_SECRET),
    });
    expect(retellSecret.status).toBe(401);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const providerSigned = await h.post(body, {
      "telnyx-signature-ed25519": sign(
        null,
        Buffer.from(`${timestamp}|${body}`),
        privateKey,
      ).toString("base64"),
      "telnyx-timestamp": timestamp,
    });
    expect(providerSigned.status).toBe(401);
    expect(await db.select().from(calls)).toHaveLength(0);

    const accepted = await h.post(body, {
      "x-tangerine-gateway-signature": gatewaySignature(body, undefined, SMS_GATEWAY_SECRET),
    });
    expect(accepted.status).toBe(200);
    const [call] = await db.select().from(calls);
    expect(call).toMatchObject({ channel: "sms", provider: "telnyx" });
    await h.sms.service.waitFor(call?.id ?? "");
    await vi.waitFor(() => expect(h.telnyx.sent.length).toBeGreaterThan(0));
  });

  it("keeps Telnyx's own Ed25519 signature in account mode", async () => {
    const h = await smsHarness({ TELNYX_PUBLIC_KEY: rawPublicKey });
    const body = inboundBody("msg_account");
    const timestamp = String(Math.floor(Date.now() / 1000));

    const gatewaySigned = await h.post(body, {
      "x-tangerine-gateway-signature": gatewaySignature(body),
    });
    expect(gatewaySigned.status).toBe(401);

    const accepted = await h.post(body, {
      "telnyx-signature-ed25519": sign(
        null,
        Buffer.from(`${timestamp}|${body}`),
        privateKey,
      ).toString("base64"),
      "telnyx-timestamp": timestamp,
    });
    expect(accepted.status).toBe(200);
    expect(await db.select().from(calls)).toHaveLength(1);
  });
});
