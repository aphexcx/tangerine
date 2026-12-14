import type { AddressInfo } from "node:net";
import type Anthropic from "@anthropic-ai/sdk";
import { serve, type WebSocketServerLike } from "@hono/node-server";
import { and, eq, isNotNull } from "drizzle-orm";
import pino from "pino";
import type { Twilio } from "twilio";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import type { AgentEvent, VoiceAgent } from "../../src/agent/types.js";
import { CallStore } from "../../src/calls/store.js";
import { closeIdleTextConversations, closeTextConversation } from "../../src/channels/store.js";
import { PROFILES } from "../../src/channels/types.js";
import { createWebChatAdapter } from "../../src/channels/web/adapter.js";
import { hashWidgetSecret } from "../../src/channels/web/keys.js";
import * as webStore from "../../src/channels/web/store.js";
import { loadConfig } from "../../src/config.js";
import {
  auditLog,
  calls,
  webhookDeliveries,
  webhookEndpoints,
  widgetKeys,
  widgetSessions,
} from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { WebhookEnvelope } from "../../src/http/schemas.js";
import { resolveLineSnapshot } from "../../src/lines/config.js";
import { createMetrics } from "../../src/metrics.js";
import { createApiKey } from "../../src/storage/api-keys.js";
import type { TriageResult } from "../../src/triage/types.js";
import { processTriageForCall } from "../../src/triage/worker.js";
import { deliver } from "../../src/webhooks/dispatch.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const ORIGIN = "https://pm.example.com";
const OTHER_ORIGIN = "https://evil.example.com";

const triageResult: TriageResult = {
  category: "plumbing",
  urgency: "routine",
  responsibility: "landlord",
  summary: "Kitchen faucet drips.",
  recommendedAction: "Ask the resident to describe the leak.",
  requiresVendor: false,
  vendorTrade: null,
  citations: [],
  confidence: 0.7,
  workOrderTitle: "Fix dripping faucet",
  model: "claude-test",
  raw: {},
};

function fakeAgent(reply = "Thanks. What is your name and unit?"): VoiceAgent {
  return {
    async *respond(): AsyncIterable<AgentEvent> {
      yield { type: "text", delta: reply };
    },
    interrupted() {},
    noteDtmf() {},
  };
}

function buildDeps(
  agent: VoiceAgent = fakeAgent(),
  onCreate?: (ctx: import("../../src/agent/types.js").CallContext) => void,
): Deps {
  return {
    config: loadConfig({
      NODE_ENV: "test",
      PUBLIC_BASE_URL: "https://tangerine.example.test",
      TANGERINE_DB_PATH: TEST_DATABASE_PATH,
      ANTHROPIC_API_KEY: "test",
      TWILIO_ACCOUNT_SID: "ACtest",
      TWILIO_AUTH_TOKEN: "test",
      WEB_CHAT_ENABLED: "true",
    }),
    log: pino({ level: "silent" }),
    db,
    metrics: createMetrics(),
    telemetry: null,
    anthropic: {} as unknown as Anthropic,
    twilio: {} as unknown as Twilio,
    callStore: new CallStore(db),
    voiceAgentFactory: {
      create: (ctx) => {
        onCreate?.(ctx);
        return agent;
      },
    },
    triage: { run: vi.fn(async () => triageResult) },
    pmsRegistry: new Map(),
  };
}

type Harness = {
  deps: Deps;
  app: ReturnType<typeof createApp>;
  web: ReturnType<typeof createWebChatAdapter>;
  orgId: string;
  propertyId: string;
  apiKey: string;
  key: string;
  keyId: string;
};

async function harness(
  agent?: VoiceAgent,
  onCreate?: (ctx: import("../../src/agent/types.js").CallContext) => void,
): Promise<Harness> {
  const deps = buildDeps(agent, onCreate);
  const web = createWebChatAdapter(deps);
  const app = createApp(deps);
  web.mount(app);
  const { orgId, propertyId, apiKey } = await seedOrg(db);
  const created = await app.request("/v1/widget-keys", {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      propertyId,
      allowedOrigins: [ORIGIN],
      branding: { title: "Maple maintenance", welcomeMessage: "How can we help?" },
    }),
  });
  expect(created.status).toBe(201);
  const body = (await created.json()) as { id: string; key: string };
  return { deps, app, web, orgId, propertyId, apiKey, key: body.key, keyId: body.id };
}

function widget(
  h: Harness,
  path: string,
  init: RequestInit & { origin?: string | null; token?: string | null } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("x-tangerine-key", h.key);
  if (init.origin !== null) headers.set("origin", init.origin ?? ORIGIN);
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  return Promise.resolve(h.app.request(path, { ...init, headers }));
}

async function createSession(h: Harness): Promise<{ sessionId: string; token: string }> {
  const res = await widget(h, "/widget/v1/sessions", { method: "POST", body: "{}" });
  expect(res.status).toBe(200);
  return (await res.json()) as { sessionId: string; token: string };
}

async function readSse(
  res: Response,
  until: (text: string) => boolean,
  timeoutMs = 3000,
): Promise<string> {
  if (!res.body) throw new Error("no SSE body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (!until(text)) {
    if (Date.now() > deadline) throw new Error(`SSE timeout; saw ${text}`);
    const chunk = await reader.read();
    if (chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  await reader.cancel();
  return text;
}

describe("widget keys and sessions", () => {
  it("removes stated leasing preferences when a text conversation closes", async () => {
    const h = await harness();
    const session = await createSession(h);
    await db
      .update(calls)
      .set({ statedLeasingPreferences: { bedrooms: 2 } })
      .where(eq(calls.id, session.sessionId));
    await closeTextConversation(db, session.sessionId);
    expect(
      (await h.deps.callStore.findById(session.sessionId))?.statedLeasingPreferences,
    ).toBeNull();
  });
  it("refuses a configured snapshot before loading widget messages", async () => {
    const h = await harness();
    const session = await createSession(h);
    const revision = resolveLineSnapshot(undefined, h.propertyId).revision;
    await db
      .update(calls)
      .set({ sessionConfigSnapshot: JSON.stringify({ kind: "configured", revision }) })
      .where(eq(calls.id, session.sessionId));
    const response = await widget(h, `/widget/v1/sessions/${session.sessionId}/messages`, {
      method: "POST",
      token: session.token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    expect(response.status).toBe(500);
    expect(await db.query.callTurns.findMany()).toHaveLength(0);
  });
  it("rejects transcript and message reconnects with an invalid snapshot", async () => {
    const h = await harness();
    const session = await createSession(h);
    await db
      .update(calls)
      .set({ sessionConfigSnapshot: "{}" })
      .where(eq(calls.id, session.sessionId));
    const transcript = await widget(h, `/widget/v1/sessions/${session.sessionId}/transcript`, {
      token: session.token,
    });
    const message = await widget(h, `/widget/v1/sessions/${session.sessionId}/messages`, {
      method: "POST",
      token: session.token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    expect(transcript.status).toBe(500);
    expect(message.status).toBe(500);
    expect(await db.query.callTurns.findMany()).toHaveLength(0);
  });
  it("rejects property-scoped keys on every widget administration route", async () => {
    const h = await harness();
    for (const propertyIds of [[h.propertyId], []]) {
      const { key } = await createApiKey(db, h.orgId, "scoped", {
        scopes: ["read", "write", "admin"],
        propertyIds,
      });
      const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
      for (const [method, path, body] of [
        ["GET", "/v1/widget-keys", undefined],
        [
          "POST",
          "/v1/widget-keys",
          JSON.stringify({ propertyId: h.propertyId, allowedOrigins: [ORIGIN] }),
        ],
        ["PATCH", `/v1/widget-keys/${h.keyId}`, JSON.stringify({ active: false })],
        ["DELETE", `/v1/widget-keys/${h.keyId}`, undefined],
      ] as const) {
        const response = await h.app.request(path, { method, headers, ...(body ? { body } : {}) });
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: { code: "scope_denied" } });
      }
    }
    const list = await h.app.request("/v1/widget-keys", {
      headers: { authorization: `Bearer ${h.apiKey}` },
    });
    expect(await list.json()).toMatchObject({
      items: [{ id: h.keyId, active: true, revokedAt: null }],
    });
    expect((await widget(h, "/widget/v1/config")).status).toBe(200);
  });

  it("requires admin scope on every widget administration route and audits denials", async () => {
    const h = await harness();
    const requests = [
      ["GET", "/v1/widget-keys", undefined, "widgetKey.list"],
      [
        "POST",
        "/v1/widget-keys",
        JSON.stringify({ propertyId: h.propertyId, allowedOrigins: [ORIGIN] }),
        "widgetKey.create",
      ],
      [
        "PATCH",
        `/v1/widget-keys/${h.keyId}`,
        JSON.stringify({ active: false }),
        "widgetKey.update",
      ],
      ["DELETE", `/v1/widget-keys/${h.keyId}`, undefined, "widgetKey.revoke"],
    ] as const;
    for (const scopes of [["read"], ["write"], ["read", "write"]] as const) {
      const { key, row } = await createApiKey(db, h.orgId, "non-admin", { scopes: [...scopes] });
      for (const [method, path, body, operationId] of requests) {
        const response = await h.app.request(path, {
          method,
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          ...(body ? { body } : {}),
        });
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: { code: "scope_denied" } });
        const entries = await db
          .select()
          .from(auditLog)
          .where(and(eq(auditLog.keyId, row.id), eq(auditLog.operationId, operationId)));
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({
          orgId: h.orgId,
          outcome: "error",
          statusCode: 403,
          errorCode: "scope_denied",
        });
      }
    }
    expect(await webStore.listWidgetKeys(db, h.orgId)).toMatchObject([
      { id: h.keyId, active: true, revokedAt: null },
    ]);
  });

  it("stores only the hash of a publishable key", async () => {
    const h = await harness();
    const rows = JSON.stringify(await db.select().from(widgetKeys));
    expect(rows).not.toContain(h.key);
    expect(rows).toContain(hashWidgetSecret(h.key));
  });

  it("stores only the hash of a session token", async () => {
    const h = await harness();
    const session = await createSession(h);
    const rows = JSON.stringify(await db.select().from(widgetSessions));
    expect(rows).not.toContain(session.token);
    expect(rows).toContain(hashWidgetSecret(session.token));
  });

  it("rolls back widget key and session changes when the success audit fails", async () => {
    const h = await harness();
    const session = await createSession(h);
    const headers = { authorization: `Bearer ${h.apiKey}`, "content-type": "application/json" };
    sqlite.exec(
      "CREATE TRIGGER reject_widget_audit BEFORE INSERT ON audit_log WHEN new.operation_id IN ('widgetKey.create', 'widgetKey.update', 'widgetKey.revoke') AND new.outcome = 'ok' BEGIN SELECT RAISE(ABORT, 'test audit failure'); END",
    );
    try {
      const path = `/v1/widget-keys/${h.keyId}`;
      const created = await h.app.request("/v1/widget-keys", {
        method: "POST",
        headers,
        body: JSON.stringify({ propertyId: h.propertyId, allowedOrigins: [ORIGIN], branding: {} }),
      });
      const patched = await h.app.request(path, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ active: false }),
      });
      const revoked = await h.app.request(path, { method: "DELETE", headers });
      expect([created.status, patched.status, revoked.status]).toEqual([500, 500, 500]);
      expect(await webStore.listWidgetKeys(db, h.orgId)).toMatchObject([
        { id: h.keyId, active: true, revokedAt: null },
      ]);
      expect(
        await db.query.widgetSessions.findFirst({
          where: eq(widgetSessions.callId, session.sessionId),
        }),
      ).toMatchObject({ revokedAt: null });
    } finally {
      sqlite.exec("DROP TRIGGER reject_widget_audit");
    }
  });

  it("creates, lists, updates and revokes a publishable key", async () => {
    const h = await harness();
    const list = await h.app.request("/v1/widget-keys", {
      headers: { authorization: `Bearer ${h.apiKey}` },
    });
    expect(list.status).toBe(200);
    const listed = (await list.json()) as { items: { id: string; prefix: string }[] };
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]?.id).toBe(h.keyId);
    expect(h.key.startsWith("tg_pub_")).toBe(true);

    const patched = await h.app.request(`/v1/widget-keys/${h.keyId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${h.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ branding: { title: "Updated" }, active: false }),
    });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ id: h.keyId, active: false });

    const config = await widget(h, "/widget/v1/config");
    expect(config.status).toBe(401);

    const revoked = await h.app.request(`/v1/widget-keys/${h.keyId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${h.apiKey}` },
    });
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toMatchObject({ id: h.keyId, revoked: true });
    const entries = await db.select().from(auditLog).where(eq(auditLog.orgId, h.orgId));
    for (const [operationId, statusCode] of [
      ["widgetKey.create", 201],
      ["widgetKey.list", 200],
      ["widgetKey.update", 200],
      ["widgetKey.revoke", 200],
    ] as const) {
      expect(entries).toContainEqual(
        expect.objectContaining({
          operationId,
          outcome: "ok",
          statusCode,
          targetIds: operationId === "widgetKey.list" ? [] : [h.keyId],
          detail: null,
        }),
      );
    }
    expect(JSON.stringify(entries)).not.toContain(h.key);
  });

  it("serves config only to an allowed origin and creates a web_chat call", async () => {
    const h = await harness();
    const config = await widget(h, "/widget/v1/config");
    expect(config.status).toBe(200);
    expect(await config.json()).toMatchObject({
      propertyName: "Maple Court",
      branding: { title: "Maple maintenance" },
    });

    expect((await widget(h, "/widget/v1/config", { origin: OTHER_ORIGIN })).status).toBe(403);
    expect((await widget(h, "/widget/v1/config", { origin: null })).status).toBe(403);
    expect(
      (
        await h.app.request("/widget/v1/config", {
          headers: { "x-tangerine-key": h.key, referer: `${ORIGIN}/page` },
        })
      ).status,
    ).toBe(200);
    expect((await h.app.request("/widget/v1/config", { headers: { origin: ORIGIN } })).status).toBe(
      401,
    );

    const preflight = await h.app.request("/widget/v1/sessions", {
      method: "OPTIONS",
      headers: {
        origin: ORIGIN,
        "access-control-request-method": "POST",
        "access-control-request-headers": "x-tangerine-key,content-type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(preflight.headers.get("vary")).toContain("Origin");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("x-tangerine-key");
    const denied = await h.app.request("/widget/v1/sessions", {
      method: "OPTIONS",
      headers: { origin: OTHER_ORIGIN, "access-control-request-method": "POST" },
    });
    expect(denied.status).toBe(204);
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();

    const session = await createSession(h);
    const [call] = await db.select().from(calls).where(eq(calls.id, session.sessionId));
    expect(call).toMatchObject({
      channel: "web_chat",
      provider: "web",
      fromNumber: null,
      toNumber: null,
      status: "in_progress",
    });
    expect(call?.smsNumberId).toBeNull();
  });

  it("judges the Referer against the allowed origins when Origin is missing", async () => {
    const h = await harness();
    const request = (path: string, headers: Record<string, string>) =>
      h.app.request(path, {
        method: path.endsWith("/sessions") ? "POST" : "GET",
        headers: { "x-tangerine-key": h.key, "content-type": "application/json", ...headers },
        ...(path.endsWith("/sessions") ? { body: "{}" } : {}),
      });

    for (const path of ["/widget/v1/config", "/widget/v1/sessions"]) {
      expect((await request(path, { referer: `${OTHER_ORIGIN}/page` })).status).toBe(403);
      expect((await request(path, { referer: `${OTHER_ORIGIN}/${ORIGIN}` })).status).toBe(403);
      expect((await request(path, { referer: `${ORIGIN}.attacker.test/page` })).status).toBe(403);
      expect((await request(path, {})).status).toBe(403);
    }
    expect((await request("/widget/v1/sessions", { referer: `${ORIGIN}/page` })).status).toBe(200);

    const session = await createSession(h);
    const transcript = `/widget/v1/sessions/${session.sessionId}/transcript`;
    const read = (headers: Record<string, string>) =>
      h.app.request(transcript, {
        headers: { authorization: `Bearer ${session.token}`, ...headers },
      });
    expect((await read({ referer: `${ORIGIN}/page` })).status).toBe(200);
    expect((await read({ referer: `${OTHER_ORIGIN}/page` })).status).toBe(401);
    expect((await read({})).status).toBe(401);
  });

  it("serves the Tangerine default look and round-trips visual branding", async () => {
    const h = await harness();
    const script = await h.app.request("/widget/v1/widget.js");
    expect(script.status).toBe(200);
    const js = await script.text();
    expect(js).toContain("--tg-color:#b23f19");
    expect(js).toContain("--tg-accent:#3d6b35");
    expect(js).toContain("data-launcher-text");
    expect(js).toContain("data-theme");

    const branding = {
      color: "#2f5d50",
      accentColor: "#c2410c",
      position: "bottom-left" as const,
      launcherText: "Message the office",
      logoUrl: "https://example.com/logo.png",
      fontSize: "large" as const,
      darkMode: "dark" as const,
      legalLinks: { privacy: "https://example.com/privacy" },
    };
    const patched = await h.app.request(`/v1/widget-keys/${h.keyId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${h.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ branding }),
    });
    expect(patched.status).toBe(200);
    const config = await widget(h, "/widget/v1/config");
    expect(config.status).toBe(200);
    expect(await config.json()).toMatchObject({ branding });
  });

  it("refuses a foreign, expired or revoked session token and a mismatched origin", async () => {
    const h = await harness();
    const session = await createSession(h);
    const path = `/widget/v1/sessions/${session.sessionId}/transcript`;

    expect((await widget(h, path, { token: session.token })).status).toBe(200);
    expect((await widget(h, path, { token: "not-a-token" })).status).toBe(401);
    expect((await widget(h, path, { token: session.token, origin: OTHER_ORIGIN })).status).toBe(
      401,
    );
    expect(
      (
        await widget(h, "/widget/v1/sessions", {
          method: "POST",
          body: "{}",
          origin: OTHER_ORIGIN,
        })
      ).status,
    ).toBe(403);
    expect((await h.app.request("/widget/v1/widget.js")).status).toBe(200);

    await db
      .update(widgetSessions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(widgetSessions.callId, session.sessionId));
    expect((await widget(h, path, { token: session.token })).status).toBe(401);

    const fresh = await createSession(h);
    await h.app.request(`/v1/widget-keys/${h.keyId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${h.apiKey}` },
    });
    expect(
      (await widget(h, `/widget/v1/sessions/${fresh.sessionId}/transcript`, { token: fresh.token }))
        .status,
    ).toBe(401);

    await db.update(calls).set({ status: "completed" }).where(eq(calls.id, fresh.sessionId));
    expect(
      (await widget(h, `/widget/v1/sessions/${fresh.sessionId}/transcript`, { token: fresh.token }))
        .status,
    ).toBe(401);
  });

  it("closes a conversation that outlives its session duration limit", async () => {
    let aborted = false;
    const agent: VoiceAgent = {
      async *respond(_text, { signal }) {
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
        aborted = true;
      },
      interrupted() {},
      noteDtmf() {},
    };
    const h = await harness(agent);
    const session = await createSession(h);
    const sent = await widget(h, `/widget/v1/sessions/${session.sessionId}/messages`, {
      method: "POST",
      token: session.token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "My kitchen sink is leaking." }),
    });
    expect(sent.status).toBe(202);

    let leased = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const [row] = await db
        .select({ id: calls.id })
        .from(calls)
        .where(and(eq(calls.id, session.sessionId), isNotNull(calls.generationLeaseId)));
      if (row) {
        leased = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(leased).toBe(true);

    await db
      .update(calls)
      .set({ startedAt: new Date(Date.now() - 9 * 60 * 60_000) })
      .where(eq(calls.id, session.sessionId));

    const res = await widget(h, `/widget/v1/sessions/${session.sessionId}/transcript`, {
      token: session.token,
    });
    expect(res.status).toBe(401);
    const [expired] = await db.select().from(calls).where(eq(calls.id, session.sessionId));
    expect(expired?.status).toBe("completed");
    expect(aborted).toBe(true);
  });

  it("filters the calls API by channel and defaults to voice", async () => {
    const h = await harness();
    await h.deps.callStore.createInbound({
      orgId: h.orgId,
      propertyId: h.propertyId,
      twilioCallSid: "CA0000000000000000000000000000009",
      fromNumber: "+15551234567",
      toNumber: "+15550001000",
    });
    const session = await createSession(h);
    const list = async (query: string) => {
      const res = await h.app.request(`/v1/calls${query}`, {
        headers: { authorization: `Bearer ${h.apiKey}` },
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { items: { id: string; channel: string }[] };
    };
    const voice = await list("");
    expect(voice.items.map((item) => item.channel)).toEqual(["voice"]);
    const all = await list("?channel=all");
    expect(all.items.map((item) => item.channel).sort()).toEqual(["voice", "web_chat"]);
    const web = await list("?channel=web_chat");
    expect(web.items.map((item) => item.id)).toEqual([session.sessionId]);
  });

  it("closes a conversation once and emits conversation.completed", async () => {
    const h = await harness();
    await db.insert(webhookEndpoints).values({
      orgId: h.orgId,
      url: "https://pm.example.com/hooks",
      secret: "whsec_test",
      events: ["conversation.completed"],
    });
    const session = await createSession(h);
    const close = await widget(h, `/widget/v1/sessions/${session.sessionId}/close`, {
      method: "POST",
      token: session.token,
    });
    expect(close.status).toBe(200);
    expect(await close.json()).toEqual({ closed: true });

    const [call] = await db.select().from(calls).where(eq(calls.id, session.sessionId));
    expect(call?.status).toBe("completed");
    expect(call?.endedAt).not.toBeNull();

    const again = await widget(h, `/widget/v1/sessions/${session.sessionId}/close`, {
      method: "POST",
      token: session.token,
    });
    expect(again.status).toBe(401);

    const deliveries = await db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.orgId, h.orgId));
    expect(deliveries.map((d) => d.eventType)).toEqual(["conversation.completed"]);
    const envelope = WebhookEnvelope.safeParse({
      id: deliveries[0]?.id,
      type: deliveries[0]?.eventType,
      createdAt: deliveries[0]?.createdAt.toISOString(),
      data: deliveries[0]?.payload,
    });
    expect(envelope.error?.issues ?? []).toEqual([]);
    if (envelope.success && envelope.data.type === "conversation.completed") {
      expect(envelope.data.data.conversation).toMatchObject({
        id: session.sessionId,
        channel: "web_chat",
        fromNumber: null,
        toNumber: null,
      });
    }
  });
});

describe("message turns", () => {
  it.each([
    ["transcript", false],
    ["events", false],
    ["transcript", true],
    ["events", true],
  ])("rejects %s read delayed across identity replacement (legacy: %s)", async (route, legacy) => {
    const h = await harness();
    const session = await createSession(h);
    if (legacy)
      await db.update(calls).set({ identityEpoch: null }).where(eq(calls.id, session.sessionId));
    let release: () => void = () => undefined;
    let started: () => void = () => undefined;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const find = webStore.findWidgetSession;
    const spy = vi.spyOn(webStore, "findWidgetSession").mockImplementationOnce(async (...args) => {
      const result = await find(...args);
      started();
      await gate;
      return result;
    });
    try {
      const request = widget(h, `/widget/v1/sessions/${session.sessionId}/${route}`, {
        token: session.token,
      });
      await waiting;
      await db
        .update(calls)
        .set({ identityEpoch: "replacement" })
        .where(eq(calls.id, session.sessionId));
      await h.deps.callStore.appendTurn(session.sessionId, {
        role: "caller",
        content: "New subject private message",
      });
      release();
      const response = await request;
      if (response.status === 200)
        expect(await response.text()).not.toContain("New subject private message");
      else expect(response.status).toBe(401);
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it.each([false, true])(
    "rejects delayed ingress across replacement (legacy epoch: %s)",
    async (legacy) => {
      const h = await harness();
      const session = await createSession(h);
      if (legacy)
        await db.update(calls).set({ identityEpoch: null }).where(eq(calls.id, session.sessionId));
      let release: () => void = () => undefined;
      let started: () => void = () => undefined;
      const waiting = new Promise<void>((resolve) => {
        started = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const text = vi.spyOn(Request.prototype, "text").mockImplementationOnce(async () => {
        started();
        await gate;
        return JSON.stringify({ text: "Previous resident's delayed message" });
      });
      try {
        const request = widget(h, `/widget/v1/sessions/${session.sessionId}/messages`, {
          method: "POST",
          token: session.token,
          body: "{}",
          headers: { "content-type": "application/json" },
        });
        await waiting;
        await db
          .update(calls)
          .set({ identityEpoch: "replacement" })
          .where(eq(calls.id, session.sessionId));
        release();
        expect((await request).status).toBe(409);
        expect(await h.deps.callStore.listTurns(session.sessionId)).toEqual([]);
      } finally {
        release();
        text.mockRestore();
      }
    },
  );

  it("initializes a legacy widget epoch before accepting a message", async () => {
    const h = await harness();
    const session = await createSession(h);
    await db.update(calls).set({ identityEpoch: null }).where(eq(calls.id, session.sessionId));
    const response = await widget(h, `/widget/v1/sessions/${session.sessionId}/messages`, {
      method: "POST",
      token: session.token,
      body: JSON.stringify({ text: "Legacy message" }),
      headers: { "content-type": "application/json" },
    });
    expect(response.status).toBe(202);
    await h.web.service.waitFor(session.sessionId);
    expect((await h.deps.callStore.findById(session.sessionId))?.identityEpoch).toBeTruthy();
    expect(
      (await h.deps.callStore.listTurns(session.sessionId)).some(
        (turn) => turn.content === "Legacy message",
      ),
    ).toBe(true);
  });

  it("cuts old transcript turns at the identity boundary and fails closed on malformed boundaries", async () => {
    const h = await harness();
    const session = await createSession(h);
    const old = await h.deps.callStore.appendTurn(session.sessionId, {
      role: "caller",
      content: "Previous resident's private details",
    });
    const getTurns = async () => {
      const res = await widget(h, `/widget/v1/sessions/${session.sessionId}/transcript`, {
        token: session.token,
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { turns: { content: string }[] }).turns.map(
        (turn) => turn.content,
      );
    };
    expect(await getTurns()).toEqual([old.content]);
    await db
      .update(calls)
      .set({
        identityEpoch: "replacement",
        historyBoundary: JSON.stringify({ version: 1, kind: "db", afterSeq: old.seq }),
      })
      .where(eq(calls.id, session.sessionId));
    await h.deps.callStore.appendTurn(session.sessionId, {
      role: "caller",
      content: "New resident's message",
    });
    expect(await getTurns()).toEqual([]);
    const call = await h.deps.callStore.findById(session.sessionId);
    if (!call) throw new Error("missing call");
    const residentId = "resident";
    const unitId = "unit";
    const lookupEvidence = JSON.stringify({
      residentId,
      unitId,
      verifiedAt: Date.now(),
      nonce: "12345678-1234-4123-8123-123456789abc",
    });
    const find = vi.spyOn(h.deps.callStore, "findById").mockResolvedValue({
      ...call,
      residentId,
      unitId,
      lookupEvidence,
    });
    const authorize = vi.spyOn(h.deps.callStore, "authorizeIdentity").mockResolvedValue(false);
    expect(await getTurns()).toEqual([]);
    expect(authorize).toHaveBeenCalledWith(
      call.orgId,
      residentId,
      unitId,
      expect.any(Date),
      call.pmsIdentityStamp,
      session.sessionId,
      lookupEvidence,
      call.historyBoundary,
    );
    authorize.mockResolvedValue(true);
    expect(await getTurns()).toEqual(["New resident's message"]);
    find.mockResolvedValue({ ...call, residentId, unitId, lookupEvidence: "invalid" });
    expect(await getTurns()).toEqual([]);
    find.mockResolvedValue({ ...call, residentId, unitId: "different-unit", lookupEvidence });
    expect(await getTurns()).toEqual([]);
    find.mockRestore();
    authorize.mockRestore();
    for (const historyBoundary of [null, "invalid"]) {
      await db.update(calls).set({ historyBoundary }).where(eq(calls.id, session.sessionId));
      expect(await getTurns()).toEqual([]);
    }
    await db
      .update(calls)
      .set({
        historyBoundary: JSON.stringify({ version: 1, kind: "fresh" }),
        lookupEvidence: "invalid",
      })
      .where(eq(calls.id, session.sessionId));
    expect(await getTurns()).toEqual([]);
  });

  it("does not replay previous-epoch buffered events on reconnect", async () => {
    const h = await harness();
    const session = await createSession(h);
    h.web.hub.publish(session.sessionId, { type: "delta", text: "Previous resident's secret" });
    await db
      .update(calls)
      .set({
        identityEpoch: "replacement",
        historyBoundary: JSON.stringify({ version: 1, kind: "db", afterSeq: -1 }),
      })
      .where(eq(calls.id, session.sessionId));
    const events = await widget(h, `/widget/v1/sessions/${session.sessionId}/events`, {
      token: session.token,
      headers: { "last-event-id": "0" },
    });
    if (!events.body) throw new Error("no SSE body");
    const reader = events.body.getReader();
    const decoder = new TextDecoder();
    let output = decoder.decode((await reader.read()).value);
    h.web.hub.publish(session.sessionId, { type: "delta", text: "Current resident's message" });
    while (!output.includes("Current resident's message")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("stream closed before current event");
      output += decoder.decode(chunk.value);
    }
    await reader.cancel();
    expect(output).not.toContain("Previous resident's secret");
  });

  it("closes a stale socket without sending an event after identity replacement", async () => {
    const h = await harness();
    const session = await createSession(h);
    const wss = new WebSocketServer({ noServer: true });
    const server = serve({
      fetch: h.app.fetch,
      port: 0,
      websocket: { server: wss as WebSocketServerLike },
    });
    if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/widget/v1/sessions/${session.sessionId}/ws`;
    const ws = new WebSocket(url, [`tg-token.${session.token}`], { origin: ORIGIN });
    const frames: string[] = [];
    ws.on("message", (data) => frames.push(String(data)));
    try {
      await vi.waitFor(() => expect(frames.some((frame) => frame.includes('"ready"'))).toBe(true));
      const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
      await db
        .update(calls)
        .set({ identityEpoch: "replacement" })
        .where(eq(calls.id, session.sessionId));
      h.web.hub.publish(session.sessionId, { type: "delta", text: "Private after replacement" });
      await closed;
      expect(frames.join("\n")).not.toContain("Private after replacement");
    } finally {
      ws.terminate();
      for (const client of wss.clients) client.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("closes active WebSocket and SSE streams before publishing after snapshot corruption", async () => {
    const h = await harness();
    const session = await createSession(h);
    const events = await widget(h, `/widget/v1/sessions/${session.sessionId}/events`, {
      token: session.token,
    });
    if (!events.body) throw new Error("no SSE body");
    const reader = events.body.getReader();
    await reader.read();
    const wss = new WebSocketServer({ noServer: true });
    const server = serve({
      fetch: h.app.fetch,
      port: 0,
      websocket: { server: wss as WebSocketServerLike },
    });
    if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
    const ws = new WebSocket(
      `ws://127.0.0.1:${(server.address() as AddressInfo).port}/widget/v1/sessions/${session.sessionId}/ws`,
      [`tg-token.${session.token}`],
      { origin: ORIGIN },
    );
    const frames: string[] = [];
    ws.on("message", (data) => frames.push(String(data)));
    try {
      await vi.waitFor(() => expect(frames.some((frame) => frame.includes('"ready"'))).toBe(true));
      const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
      await db
        .update(calls)
        .set({ sessionConfigSnapshot: "{}" })
        .where(eq(calls.id, session.sessionId));
      h.web.hub.publish(session.sessionId, { type: "delta", text: "must not escape" });
      await closed;
      const next = await reader.read();
      expect(next.done).toBe(true);
      expect(frames.join("\n")).not.toContain("must not escape");
    } finally {
      await reader.cancel();
      ws.terminate();
      for (const client of wss.clients) client.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("persists the caller and agent turns and streams them over SSE", async () => {
    const h = await harness();
    const session = await createSession(h);
    const events = await widget(h, `/widget/v1/sessions/${session.sessionId}/events`, {
      token: session.token,
    });
    expect(events.status).toBe(200);
    const ready = await readSse(events, (text) => text.includes("event: ready"));
    expect(ready).toContain("event: ready");

    const sent = await widget(h, `/widget/v1/sessions/${session.sessionId}/messages`, {
      method: "POST",
      token: session.token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "My kitchen sink is leaking." }),
    });
    expect(sent.status).toBe(202);
    await h.web.service.waitFor(session.sessionId);

    const transcript = await widget(h, `/widget/v1/sessions/${session.sessionId}/transcript`, {
      token: session.token,
    });
    const body = (await transcript.json()) as {
      turns: { role: string; content: string }[];
    };
    expect(body.turns.map((t) => [t.role, t.content])).toEqual([
      ["caller", "My kitchen sink is leaking."],
      ["agent", "Thanks. What is your name and unit?"],
    ]);
  });

  it("serves the stored transcript after the live buffer is lost", async () => {
    const h = await harness();
    const session = await createSession(h);
    const sent = await widget(h, `/widget/v1/sessions/${session.sessionId}/messages`, {
      method: "POST",
      token: session.token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "My kitchen sink is leaking." }),
    });
    expect(sent.status).toBe(202);
    await h.web.service.waitFor(session.sessionId);
    h.web.hub.drop(session.sessionId);
    const restarted = createWebChatAdapter(h.deps);
    for (const web of [h.web, restarted]) {
      const app = createApp(h.deps);
      web.mount(app);
      const transcript = await widget(
        { ...h, app },
        `/widget/v1/sessions/${session.sessionId}/transcript`,
        {
          token: session.token,
        },
      );
      const body = (await transcript.json()) as { turns: { role: string; content: string }[] };
      expect(body.turns.map((t) => [t.role, t.content])).toEqual([
        ["caller", "My kitchen sink is leaking."],
        ["agent", "Thanks. What is your name and unit?"],
      ]);
    }
  });

  it("streams a turn over a WebSocket with the token in the subprotocol", async () => {
    const h = await harness();
    const session = await createSession(h);
    const wss = new WebSocketServer({ noServer: true, maxPayload: 1_048_576 });
    const server = serve({
      fetch: h.app.fetch,
      port: 0,
      websocket: { server: wss as WebSocketServerLike },
    });
    if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const ws = new WebSocket(
      `${base.replace("http", "ws")}/widget/v1/sessions/${session.sessionId}/ws`,
      [`tg-token.${session.token}`],
      { origin: ORIGIN },
    );
    const frames: Record<string, unknown>[] = [];
    ws.on("message", (data) => frames.push(JSON.parse(String(data)) as Record<string, unknown>));
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      await vi.waitFor(() => expect(frames.some((f) => f.type === "ready")).toBe(true));
      ws.send(JSON.stringify({ text: "The heat is out." }));
      await vi.waitFor(() =>
        expect(
          frames.some(
            (f) =>
              (f.event as { type?: string; text?: string } | undefined)?.type === "message" &&
              (f.event as { text?: string }).text === "Thanks. What is your name and unit?",
          ),
        ).toBe(true),
      );
    } finally {
      ws.terminate();
      for (const client of wss.clients) client.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each(["key revocation", "key disabled", "session revoked", "session expired"])(
    "closes an open WebSocket before accepting a message after %s",
    async (change) => {
      const h = await harness();
      const session = await createSession(h);
      const wss = new WebSocketServer({ noServer: true });
      const server = serve({
        fetch: h.app.fetch,
        port: 0,
        websocket: { server: wss as WebSocketServerLike },
      });
      if (!server.listening)
        await new Promise<void>((resolve) => server.once("listening", resolve));
      const ws = new WebSocket(
        `ws://127.0.0.1:${(server.address() as AddressInfo).port}/widget/v1/sessions/${session.sessionId}/ws`,
        [`tg-token.${session.token}`],
        { origin: ORIGIN },
      );
      const frames: Record<string, unknown>[] = [];
      ws.on("message", (data) => frames.push(JSON.parse(String(data)) as Record<string, unknown>));
      try {
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
        await vi.waitFor(() => expect(frames.some((frame) => frame.type === "ready")).toBe(true));
        if (change === "key revocation" || change === "key disabled") {
          const response = await h.app.request(`/v1/widget-keys/${h.keyId}`, {
            method: change === "key revocation" ? "DELETE" : "PATCH",
            headers: { authorization: `Bearer ${h.apiKey}`, "content-type": "application/json" },
            ...(change === "key disabled" ? { body: JSON.stringify({ active: false }) } : {}),
          });
          expect(response.status).toBe(200);
        } else {
          await db
            .update(widgetSessions)
            .set(
              change === "session revoked" ? { revokedAt: new Date() } : { expiresAt: new Date(0) },
            )
            .where(eq(widgetSessions.callId, session.sessionId));
        }
        const closed = new Promise<{ code: number; reason: string }>((resolve) => {
          ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
        });
        ws.send(
          change === "session revoked"
            ? "not JSON"
            : JSON.stringify({ text: "Must not be accepted" }),
        );
        await expect(
          Promise.race([closed, new Promise((resolve) => setTimeout(() => resolve(null), 1000))]),
        ).resolves.toEqual({ code: 1008, reason: "Session revoked" });
        const turns = await h.deps.callStore.listTurns(session.sessionId);
        expect(turns.some((turn) => turn.content === "Must not be accepted")).toBe(false);
      } finally {
        ws.terminate();
        for (const client of wss.clients) client.terminate();
        wss.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it.each(["sweep", "outbound event"])(
    "closes a silent revoked WebSocket on %s without sending new data",
    async (trigger) => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const h = await harness({
        async *respond() {
          await gate;
          yield { type: "text", delta: "Must not reach the revoked socket" };
        },
        interrupted() {},
        noteDtmf() {},
      });
      const session = await createSession(h);
      const wss = new WebSocketServer({ noServer: true });
      const server = serve({
        fetch: h.app.fetch,
        port: 0,
        websocket: { server: wss as WebSocketServerLike },
      });
      if (!server.listening)
        await new Promise<void>((resolve) => server.once("listening", resolve));
      const ws = new WebSocket(
        `ws://127.0.0.1:${(server.address() as AddressInfo).port}/widget/v1/sessions/${session.sessionId}/ws`,
        [`tg-token.${session.token}`],
        { origin: ORIGIN },
      );
      const frames: Record<string, unknown>[] = [];
      ws.on("message", (data) => frames.push(JSON.parse(String(data)) as Record<string, unknown>));
      try {
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
        await vi.waitFor(() => expect(frames.some((frame) => frame.type === "ready")).toBe(true));
        if (trigger === "outbound event") {
          const response = await widget(h, `/widget/v1/sessions/${session.sessionId}/messages`, {
            method: "POST",
            token: session.token,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ text: "Start a turn" }),
          });
          expect(response.status).toBe(202);
          await vi.waitFor(() =>
            expect(
              frames.some((frame) => (frame.event as { type?: string })?.type === "typing"),
            ).toBe(true),
          );
        }
        const closed = new Promise<{ code: number; reason: string }>((resolve) => {
          ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
        });
        const revoked = await h.app.request(`/v1/widget-keys/${h.keyId}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${h.apiKey}` },
        });
        expect(revoked.status).toBe(200);
        const count = frames.length;
        if (trigger === "outbound event") release();
        await expect(
          Promise.race([
            closed,
            new Promise((resolve) =>
              setTimeout(() => resolve(null), trigger === "sweep" ? 29_000 : 2_000),
            ),
          ]),
        ).resolves.toEqual({ code: 1008, reason: "Session revoked" });
        expect(frames.slice(count)).toEqual([]);
      } finally {
        release();
        ws.terminate();
        for (const client of wss.clients) client.terminate();
        wss.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
    35_000,
  );

  it.each(["HTTP close", "maximum duration", "revoked session", "queued event"])(
    "sends the terminal frame only to authorized sockets on %s",
    async (trigger) => {
      const h = await harness();
      const session = await createSession(h);
      const wss = new WebSocketServer({ noServer: true });
      const server = serve({
        fetch: h.app.fetch,
        port: 0,
        websocket: { server: wss as WebSocketServerLike },
      });
      if (!server.listening)
        await new Promise<void>((resolve) => server.once("listening", resolve));
      const ws = new WebSocket(
        `ws://127.0.0.1:${(server.address() as AddressInfo).port}/widget/v1/sessions/${session.sessionId}/ws`,
        [`tg-token.${session.token}`],
        { origin: ORIGIN },
      );
      const frames: Record<string, unknown>[] = [];
      ws.on("message", (data) => frames.push(JSON.parse(String(data)) as Record<string, unknown>));
      const maxDuration = PROFILES.web_chat.session.maxDurationMs;
      let release = () => {};
      let restore: (() => void) | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
        await vi.waitFor(() => expect(frames.some((frame) => frame.type === "ready")).toBe(true));
        const closed = new Promise<number>((resolve) => ws.once("close", resolve));
        if (trigger === "queued event") {
          const original = webStore.widgetSessionAuthorization;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          const spy = vi
            .spyOn(webStore, "widgetSessionAuthorization")
            .mockImplementationOnce(async (...args) => {
              await gate;
              return original(...args);
            });
          restore = () => spy.mockRestore();
          h.web.hub.publish(session.sessionId, { type: "typing" });
          await vi.waitFor(() => expect(spy).toHaveBeenCalled());
        }
        if (trigger === "HTTP close" || trigger === "queued event") {
          const response = await widget(h, `/widget/v1/sessions/${session.sessionId}/close`, {
            method: "POST",
            token: session.token,
          });
          expect(response.status).toBe(200);
          release();
        } else if (trigger === "maximum duration") {
          PROFILES.web_chat.session.maxDurationMs = 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          ws.send(JSON.stringify({ text: "Message after duration" }));
        } else {
          await db
            .update(widgetSessions)
            .set({ revokedAt: new Date() })
            .where(eq(widgetSessions.callId, session.sessionId));
          await db
            .update(calls)
            .set({ status: "completed" })
            .where(eq(calls.id, session.sessionId));
          h.web.hub.publish(session.sessionId, { type: "closed" });
        }
        if (trigger === "revoked session") {
          await expect(closed).resolves.toBe(1008);
          expect(
            frames.some(
              (frame) =>
                frame.type === "closed" || (frame.event as { type?: string })?.type === "closed",
            ),
          ).toBe(false);
        } else {
          await vi.waitFor(() =>
            expect(
              frames.some(
                (frame) =>
                  frame.type === "closed" || (frame.event as { type?: string })?.type === "closed",
              ),
            ).toBe(true),
          );
        }
      } finally {
        release();
        restore?.();
        PROFILES.web_chat.session.maxDurationMs = maxDuration;
        ws.terminate();
        for (const client of wss.clients) client.terminate();
        wss.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it("does not replay the transcript when a WebSocket reconnects", async () => {
    const h = await harness();
    const session = await createSession(h);
    const wss = new WebSocketServer({ noServer: true, maxPayload: 1_048_576 });
    const server = serve({
      fetch: h.app.fetch,
      port: 0,
      websocket: { server: wss as WebSocketServerLike },
    });
    if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = `${base.replace("http", "ws")}/widget/v1/sessions/${session.sessionId}/ws`;
    const connect = () => {
      const ws = new WebSocket(url, [`tg-token.${session.token}`], { origin: ORIGIN });
      const frames: Record<string, unknown>[] = [];
      ws.on("message", (data) => frames.push(JSON.parse(String(data)) as Record<string, unknown>));
      return { ws, frames };
    };
    try {
      const first = connect();
      await new Promise<void>((resolve, reject) => {
        first.ws.once("open", resolve);
        first.ws.once("error", reject);
      });
      await vi.waitFor(() => expect(first.frames.some((f) => f.type === "ready")).toBe(true));
      first.ws.send(JSON.stringify({ text: "The heat is out." }));
      await vi.waitFor(() =>
        expect(
          first.frames.some((f) => (f.event as { type?: string } | undefined)?.type === "message"),
        ).toBe(true),
      );
      first.ws.terminate();

      const second = connect();
      await new Promise<void>((resolve, reject) => {
        second.ws.once("open", resolve);
        second.ws.once("error", reject);
      });
      await vi.waitFor(() => expect(second.frames.some((f) => f.type === "ready")).toBe(true));
      const ready = second.frames.find((f) => f.type === "ready") as
        | { turns?: { role: string }[] }
        | undefined;
      expect(ready?.turns?.some((turn) => turn.role === "agent")).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(
        second.frames.some((f) => (f.event as { type?: string } | undefined)?.type === "message"),
      ).toBe(false);
      second.ws.terminate();
    } finally {
      for (const client of wss.clients) client.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("persists every accepted message and runs the queued turn after a supersession", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = await harness({
      async *respond(): AsyncIterable<AgentEvent> {
        await gate;
        yield { type: "text", delta: "Thanks, I have that." };
      },
      interrupted() {},
      noteDtmf() {},
    });
    const session = await createSession(h);
    const send = (text: string) =>
      widget(h, `/widget/v1/sessions/${session.sessionId}/messages`, {
        method: "POST",
        token: session.token,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
    expect((await send("First message.")).status).toBe(202);
    expect((await send("Second message.")).status).toBe(202);
    release();
    await h.web.service.waitFor(session.sessionId);
    const transcript = await widget(h, `/widget/v1/sessions/${session.sessionId}/transcript`, {
      token: session.token,
    });
    const body = (await transcript.json()) as { turns: { role: string; content: string }[] };
    expect(body.turns.filter((t) => t.role === "caller").map((t) => t.content)).toEqual([
      "First message.",
      "Second message.",
    ]);
    expect(body.turns.some((t) => t.role === "agent" && t.content === "Thanks, I have that.")).toBe(
      true,
    );
  });

  it("does not pass the current caller turn to the model twice", async () => {
    const captured: { prior?: string[] } = {};
    const h = await harness(
      {
        async *respond(_text: string): AsyncIterable<AgentEvent> {
          yield { type: "text", delta: "Thanks." };
        },
        interrupted() {},
        noteDtmf() {},
      },
      (ctx) => {
        captured.prior = ctx.priorTurns.map((turn) => turn.content);
      },
    );
    const session = await createSession(h);
    const sent = await widget(h, `/widget/v1/sessions/${session.sessionId}/messages`, {
      method: "POST",
      token: session.token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Only once." }),
    });
    expect(sent.status).toBe(202);
    await h.web.service.waitFor(session.sessionId);
    expect(captured.prior).not.toContain("Only once.");
  });

  it("commits the approved closing when an emergency ends the turn", async () => {
    const h = await harness({
      async *respond(): AsyncIterable<AgentEvent> {
        yield { type: "text", delta: "I am logging this now. " };
        yield {
          type: "tool",
          name: "escalate_emergency",
          input: {},
          output: "Emergency work order logged.",
          isError: false,
        };
        yield {
          type: "end_call",
          reason: "emergency",
          handoffData: { emergencyType: "property", callbackNumber: "+15551234567" },
        };
      },
      interrupted() {},
      noteDtmf() {},
    });
    const session = await createSession(h);
    const sent = await widget(h, `/widget/v1/sessions/${session.sessionId}/messages`, {
      method: "POST",
      token: session.token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Water is pouring through my ceiling." }),
    });
    expect(sent.status).toBe(202);
    await h.web.service.waitFor(session.sessionId);
    const transcript = await widget(h, `/widget/v1/sessions/${session.sessionId}/transcript`, {
      token: session.token,
    });
    const body = (await transcript.json()) as { turns: { role: string; content: string }[] };
    expect(body.turns.at(-1)).toMatchObject({
      role: "agent",
      content: "The office will call you back shortly. I have logged this as an emergency.",
    });
    expect(body.turns.some((turn) => turn.content === "I am logging this now. ")).toBe(true);
  });

  it("rate limits messages per session", async () => {
    const h = await harness();
    const session = await createSession(h);
    for (let i = 0; i < 20; i += 1) {
      const res = await widget(h, `/widget/v1/sessions/${session.sessionId}/messages`, {
        method: "POST",
        token: session.token,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: `message ${i}` }),
      });
      expect(res.status).toBe(202);
    }
    const limited = await widget(h, `/widget/v1/sessions/${session.sessionId}/messages`, {
      method: "POST",
      token: session.token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "one too many" }),
    });
    expect(limited.status).toBe(429);
    await h.web.service.waitFor(session.sessionId);
  });
});

describe("idle cleanup and triage", () => {
  it("closes an idle web conversation but skips a live lease and voice calls", async () => {
    const h = await harness();
    const idle = await h.deps.callStore.createTextCall({
      orgId: h.orgId,
      propertyId: h.propertyId,
      provider: "web",
      providerCallId: "idle-session",
      channel: "web_chat",
      fromNumber: null,
      toNumber: null,
      recognition: { tier: "anonymous", reason: "not_recognized" },
    });
    await db
      .update(calls)
      .set({ lastActivityAt: new Date(Date.now() - 31 * 60_000) })
      .where(eq(calls.id, idle.id));
    const leased = await h.deps.callStore.createTextCall({
      orgId: h.orgId,
      propertyId: h.propertyId,
      provider: "web",
      providerCallId: "leased-session",
      channel: "web_chat",
      fromNumber: null,
      toNumber: null,
      recognition: { tier: "anonymous", reason: "not_recognized" },
    });
    await db
      .update(calls)
      .set({
        lastActivityAt: new Date(Date.now() - 31 * 60_000),
        generationLeaseId: "11111111-1111-4111-8111-111111111111",
        generationLeaseExpiresAt: new Date(Date.now() + 60_000),
      })
      .where(eq(calls.id, leased.id));

    const { closeTextConversation } = await import("../../src/channels/store.js");
    expect(
      await closeTextConversation(db, leased.id, {
        idleBefore: new Date(Date.now() - 30 * 60_000),
      }),
    ).toBeNull();
    const fresh = await h.deps.callStore.createTextCall({
      orgId: h.orgId,
      propertyId: h.propertyId,
      provider: "web",
      providerCallId: "fresh-session",
      channel: "web_chat",
      fromNumber: null,
      toNumber: null,
      recognition: { tier: "anonymous", reason: "not_recognized" },
    });
    expect(
      await closeTextConversation(db, fresh.id, {
        idleBefore: new Date(Date.now() - 30 * 60_000),
      }),
    ).toBeNull();

    const closed = await closeIdleTextConversations(db, {
      smsMs: 12 * 60 * 60_000,
      webChatMs: 30 * 60_000,
    });
    expect(closed).toBe(1);
    const [idleRow] = await db.select().from(calls).where(eq(calls.id, idle.id));
    const [leasedRow] = await db.select().from(calls).where(eq(calls.id, leased.id));
    expect(idleRow?.status).toBe("completed");
    expect(leasedRow?.status).toBe("in_progress");
  });

  it("emits conversation.triaged for a text conversation", async () => {
    const h = await harness();
    await db.insert(webhookEndpoints).values({
      orgId: h.orgId,
      url: "https://pm.example.com/hooks",
      secret: "whsec_test",
      events: ["conversation.triaged"],
    });
    const call = await h.deps.callStore.createTextCall({
      orgId: h.orgId,
      propertyId: h.propertyId,
      provider: "web",
      providerCallId: "triage-session",
      channel: "web_chat",
      fromNumber: null,
      toNumber: null,
      recognition: { tier: "anonymous", reason: "not_recognized" },
    });
    await h.deps.callStore.appendTurn(call.id, {
      role: "caller",
      content: "My kitchen sink is leaking.",
    });
    await h.deps.callStore.appendTurn(call.id, {
      role: "agent",
      content: "Thanks. What is your name and unit?",
    });
    const { closeTextConversation } = await import("../../src/channels/store.js");
    expect(await closeTextConversation(db, call.id)).not.toBeNull();
    const claimed = await db.transaction((tx) => h.deps.callStore.claimForTriage(tx));
    expect(claimed?.id).toBe(call.id);
    expect(await processTriageForCall(h.deps, call.id)).toBe("completed");

    const deliveries = await db
      .select()
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.orgId, h.orgId),
          eq(webhookDeliveries.eventType, "conversation.triaged"),
        ),
      );
    expect(deliveries).toHaveLength(1);
    const [delivery] = deliveries;
    if (!delivery) throw new Error("conversation triage delivery missing");
    let payload: unknown;
    const outcome = await deliver(
      { url: "https://pm.example.com/hooks", secret: "whsec_test" },
      delivery,
      async (_url, init) => {
        payload = JSON.parse(String(init?.body));
        return new Response(null, { status: 204 });
      },
      Math.floor(Date.now() / 1000),
    );
    expect(outcome.ok).toBe(true);
    expect(payload).not.toHaveProperty("data.triage.raw");
    expect(payload).toHaveProperty("data.triage.category", "plumbing");
    const envelope = WebhookEnvelope.safeParse(payload);
    expect(envelope.error?.issues ?? []).toEqual([]);
    if (envelope.success && envelope.data.type === "conversation.triaged") {
      expect(envelope.data.data.conversation.channel).toBe("web_chat");
      expect(envelope.data.data.triage.summary).toBe("Kitchen faucet drips.");
    }
  });
});
