import type Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import pino from "pino";
import twilio, { type Twilio } from "twilio";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { emergencyDisposition } from "../../src/agent/emergency.js";
import { CallStore } from "../../src/calls/store.js";
import { loadConfig } from "../../src/config.js";
import {
  calls,
  organizations,
  properties,
  residents,
  units,
  webhookDeliveries,
  webhookEndpoints,
} from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { errorHandler } from "../../src/http/errors.js";
import { resolveLineSnapshot } from "../../src/lines/config.js";
import { createMetrics } from "../../src/metrics.js";
import { verifyRelayToken } from "../../src/twilio/relay/token.js";
import { createTwilioRoutes } from "../../src/twilio/voice-routes.js";
import { installOtelMetrics, type OtelMetrics } from "../fakes/otel-metrics.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const AUTH_TOKEN = "test_auth_token";
const PUBLIC_BASE_URL = "https://tangerine.example.test";
const CALL_SID = "CA0000000000000000000000000000001";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
let otel: OtelMetrics;
beforeEach(async () => {
  await truncateAll(db);
  otel = installOtelMetrics();
});

function buildDeps(): Deps {
  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL,
    TANGERINE_DB_PATH: TEST_DATABASE_PATH,
    ANTHROPIC_API_KEY: "test",
    TWILIO_ACCOUNT_SID: "ACtest",
    TWILIO_AUTH_TOKEN: AUTH_TOKEN,
    TWILIO_VALIDATE_SIGNATURES: "true",
  });
  const twilioStub = {
    calls: () => ({ recordings: { create: vi.fn(async () => ({ sid: "RE1" })) } }),
  } as unknown as Twilio;
  return {
    config,
    log: pino({ level: "silent" }),
    db,
    metrics: createMetrics(otel.meter),
    telemetry: null,
    anthropic: {} as unknown as Anthropic,
    twilio: twilioStub,
    callStore: new CallStore(db, createMetrics(otel.meter)),
    voiceAgentFactory: { create: vi.fn() },
    triage: { run: vi.fn() },
    pmsRegistry: new Map(),
  };
}

function buildApp(deps: Deps) {
  const app = new Hono();
  app.onError(errorHandler(deps.log));
  app.route("/twilio", createTwilioRoutes(deps));
  return app;
}

function greetingWithoutToken(xml: string): string {
  const match = /welcomeGreeting="([^"]*)"/.exec(xml);
  if (!match?.[1]) throw new Error("welcomeGreeting attribute missing");
  return match[1];
}

function signed(app: Hono, path: string, params: Record<string, string>, sign = true) {
  const signature = twilio.getExpectedTwilioSignature(
    AUTH_TOKEN,
    `${PUBLIC_BASE_URL}${path}`,
    params,
  );
  return app.request(`http://localhost:3000${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(sign ? { "x-twilio-signature": signature } : {}),
    },
    body: new URLSearchParams(params).toString(),
  });
}

const voiceParams = (to = "+15550001000") => ({ CallSid: CALL_SID, From: "+15551234567", To: to });

describe("POST /twilio/voice", () => {
  it("does not greet a recognized resident on a configured snapshot", async () => {
    const deps = buildDeps();
    const { orgId, propertyId } = await seedOrg(db);
    await db
      .update(organizations)
      .set({ callerRecognition: "greet_first_name" })
      .where(eq(organizations.id, orgId));
    const [unit] = await db.insert(units).values({ propertyId, label: "5D" }).returning();
    await db.insert(residents).values({
      orgId,
      unitId: unit?.id,
      name: "Marcus Bell",
      firstName: "Marcus",
      phone: "+18435550106",
    });
    const params = { ...voiceParams(), From: "+18435550106" };
    const call = await deps.callStore.createInbound({
      orgId,
      propertyId,
      twilioCallSid: CALL_SID,
      fromNumber: params.From,
      toNumber: params.To,
    });
    expect(call.recognition.tier).toBe("recognized");
    const snapshot = { ...resolveLineSnapshot(undefined, propertyId), kind: "configured" };
    await db
      .update(calls)
      .set({ sessionConfigSnapshot: JSON.stringify(snapshot) })
      .where(eq(calls.id, call.id));
    const response = await signed(buildApp(deps), "/twilio/voice", params);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("ConversationRelay");
  });

  it("rejects a snapshot change after disclosure and before greeting publication", async () => {
    const deps = buildDeps();
    await seedOrg(db);
    const run = deps.callStore.runWithIdentityEpoch.bind(deps.callStore);
    const spy = vi
      .spyOn(deps.callStore, "runWithIdentityEpoch")
      .mockImplementationOnce(async (callId, epoch, fn, snapshot) => {
        await db.update(calls).set({ sessionConfigSnapshot: "{}" }).where(eq(calls.id, callId));
        return run(callId, epoch, fn, snapshot);
      });
    try {
      const response = await signed(buildApp(deps), "/twilio/voice", voiceParams());
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain("ConversationRelay");
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects a retry with an invalid session snapshot before greeting", async () => {
    const deps = buildDeps();
    const app = buildApp(deps);
    await seedOrg(db);
    expect((await signed(app, "/twilio/voice", voiceParams())).status).toBe(200);
    await db
      .update(calls)
      .set({ sessionConfigSnapshot: "{}" })
      .where(eq(calls.twilioCallSid, CALL_SID));
    const retry = await signed(app, "/twilio/voice", voiceParams());
    expect(retry.status).toBe(500);
    expect(await retry.text()).not.toContain("ConversationRelay");
  });
  it("rejects an unsigned request", async () => {
    const deps = buildDeps();
    await seedOrg(db);
    const res = await signed(buildApp(deps), "/twilio/voice", voiceParams(), false);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_signature" } });
    expect(await db.select().from(calls)).toHaveLength(0);
  });

  it("leaves the relay WebSocket upgrade on the same prefix unsigned", async () => {
    const deps = buildDeps();
    const app = buildApp(deps);
    app.get("/twilio/relay", (c) => c.text("upgrade"));
    const res = await app.request("http://localhost:3000/twilio/relay");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("upgrade");
  });

  it("says goodbye and hangs up for an unknown number", async () => {
    const deps = buildDeps();
    await seedOrg(db);
    const res = await signed(buildApp(deps), "/twilio/voice", voiceParams("+15550000000"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/xml");
    const xml = await res.text();
    expect(xml).toContain("<Say>");
    expect(xml).toContain("<Hangup/>");
    expect(xml).not.toContain("ConversationRelay");
    expect(await db.select().from(calls)).toHaveLength(0);
    expect(await otel.counter("tangerine.calls.started")).toBe(0);
  });

  it("creates the call and connects ConversationRelay for a known number", async () => {
    const deps = buildDeps();
    const { propertyId } = await seedOrg(db);
    const res = await signed(buildApp(deps), "/twilio/voice", voiceParams());
    expect(res.status).toBe(200);
    const xml = await res.text();
    const [call] = await db.select().from(calls);
    expect(call).toMatchObject({ twilioCallSid: CALL_SID, propertyId, status: "in_progress" });
    expect(xml).toContain(
      `<Connect action="${PUBLIC_BASE_URL}/twilio/voice/action" method="POST">`,
    );
    expect(xml).toContain(`<ConversationRelay url="wss://tangerine.example.test/twilio/relay"`);
    expect(xml).toContain(`<Parameter name="callId" value="${call?.id}"/>`);
    const token = /<Parameter name="token" value="([^"]+)"\/>/.exec(xml)?.[1];
    expect(token).toBeDefined();
    expect(verifyRelayToken(AUTH_TOKEN, call?.id ?? "", CALL_SID, token)).toBe(true);
    expect(verifyRelayToken("other", call?.id ?? "", CALL_SID, token)).toBe(false);
    expect(xml).toContain("Thanks for calling the maintenance line for Maple Court.");
    expect(xml).toContain('applicationReconnect="true"');
    expect(
      await otel.counter("tangerine.calls.started", { channel: "voice", provider: "twilio" }),
    ).toBe(1);
  });

  it("keeps the relay token out of the call row and the logs", async () => {
    const lines: string[] = [];
    const deps = {
      ...buildDeps(),
      log: pino({ level: "trace" }, { write: (line: string) => lines.push(line) }),
    };
    await seedOrg(db);
    const xml = await (await signed(buildApp(deps), "/twilio/voice", voiceParams())).text();
    const token = /<Parameter name="token" value="([^"]+)"\/>/.exec(xml)?.[1] ?? "";
    expect(token).not.toBe("");
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((line) => line.includes(token))).toEqual([]);
    expect(JSON.stringify(await db.select().from(calls))).not.toContain(token);
  });

  it("counts a retried voice webhook once", async () => {
    const deps = buildDeps();
    const app = buildApp(deps);
    await seedOrg(db);
    await signed(app, "/twilio/voice", voiceParams());
    const retry = await signed(app, "/twilio/voice", voiceParams());
    expect(retry.status).toBe(200);
    expect(await retry.text()).toContain("ConversationRelay");
    expect(await db.select().from(calls)).toHaveLength(1);
    expect(
      await otel.counter("tangerine.calls.started", { channel: "voice", provider: "twilio" }),
    ).toBe(1);
  });

  it("asks a recognized caller whether it is them by first name only, and keeps the greeting on a retry", async () => {
    const deps = buildDeps();
    const app = buildApp(deps);
    const { orgId, propertyId } = await seedOrg(db);
    const [unit] = await db.insert(units).values({ propertyId, label: "5D" }).returning();
    await db.insert(residents).values({
      orgId,
      unitId: unit?.id,
      name: "Marcus Bell",
      firstName: "Marcus",
      phone: "+18435550106",
    });
    const params = { ...voiceParams(), From: "+18435550106" };
    const standard =
      "This call may be recorded. Thanks for calling the maintenance line for Maple Court. What can I help you with?";
    const recognized =
      "This call may be recorded. Thanks for calling the maintenance line for Maple Court. Is this Marcus?";

    const off = await (await signed(app, "/twilio/voice", params)).text();
    expect(off).toContain(`welcomeGreeting="${standard}"`);
    expect(off).toContain('welcomeGreetingInterruptible="none"');

    await db.delete(calls);
    await db
      .update(organizations)
      .set({ callerRecognition: "greet_first_name" })
      .where(eq(organizations.id, orgId));
    const on = await (await signed(app, "/twilio/voice", params)).text();
    expect(on).toContain(`welcomeGreeting="${recognized}"`);
    expect(greetingWithoutToken(on)).not.toMatch(/Bell|5D/);
    await db
      .update(organizations)
      .set({ callerRecognition: "off" })
      .where(eq(organizations.id, orgId));
    const retry = await (await signed(app, "/twilio/voice", params)).text();
    expect(retry).toContain(`welcomeGreeting="${recognized}"`);

    await db.delete(calls);
    const other = await (
      await signed(app, "/twilio/voice", { ...params, From: "+18435550199" })
    ).text();
    expect(other).toContain(`welcomeGreeting="${standard}"`);
  });

  it("uses the organization's custom disclosure or disables it", async () => {
    const app = buildApp(buildDeps());
    const { orgId } = await seedOrg(db);
    await db
      .update(organizations)
      .set({ recordingDisclosureText: "Calls are recorded & reviewed." })
      .where(eq(organizations.id, orgId));
    const custom = await (await signed(app, "/twilio/voice", voiceParams())).text();
    expect(greetingWithoutToken(custom)).toMatch(/^Calls are recorded &amp; reviewed\. Thanks/);
    await db
      .update(organizations)
      .set({ recordingDisclosureEnabled: false })
      .where(eq(organizations.id, orgId));
    const disabled = await (await signed(app, "/twilio/voice", voiceParams())).text();
    expect(greetingWithoutToken(disabled)).toMatch(/^Thanks for calling/);
    expect(disabled).toContain('welcomeGreetingInterruptible="any"');
  });
});

describe("POST /twilio/voice/status", () => {
  it("closes the call and enqueues call.completed for subscribed endpoints", async () => {
    const deps = buildDeps();
    const entries: Array<Record<string, unknown>> = [];
    deps.log = pino({}, { write: (line) => entries.push(JSON.parse(line)) });
    const app = buildApp(deps);
    const { orgId } = await seedOrg(db);
    await db.insert(webhookEndpoints).values({
      orgId,
      url: "https://pm.example.test/hooks",
      secret: "whsec_test",
      events: ["call.completed"],
    });
    await signed(app, "/twilio/voice", voiceParams());
    await db
      .update(calls)
      .set({ triageStatus: "skipped" })
      .where(eq(calls.twilioCallSid, CALL_SID));

    const res = await signed(app, "/twilio/voice/status", {
      CallSid: CALL_SID,
      CallStatus: "completed",
      CallDuration: "42",
    });
    expect(res.status).toBe(204);
    const [call] = await db.select().from(calls);
    expect(call).toMatchObject({
      status: "completed",
      durationSeconds: 42,
      triageStatus: "pending",
    });
    expect(call?.endedAt).toBeInstanceOf(Date);
    expect(entries.filter((entry) => entry.machine === "triage")).toEqual([
      expect.objectContaining({
        id: call?.id,
        from: "skipped",
        event: "close",
        to: "pending",
        actor: "twilio-status",
      }),
    ]);
    const deliveries = await db.select().from(webhookDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.eventType).toBe("call.completed");
    expect(deliveries[0]?.payload).toMatchObject({
      call: { id: call?.id, twilioCallSid: CALL_SID, status: "completed", durationSeconds: 42 },
    });
    expect(await otel.counter("tangerine.calls.ended", { status: "completed" })).toBe(1);
  });

  it("treats a repeated status callback as a no-op", async () => {
    const deps = buildDeps();
    const app = buildApp(deps);
    const { orgId } = await seedOrg(db);
    await db.insert(webhookEndpoints).values({
      orgId,
      url: "https://pm.example.test/hooks",
      secret: "whsec_test",
      events: ["call.completed"],
    });
    await signed(app, "/twilio/voice", voiceParams());
    const params = { CallSid: CALL_SID, CallStatus: "completed", CallDuration: "42" };
    await signed(app, "/twilio/voice/status", params);
    const again = await signed(app, "/twilio/voice/status", { ...params, CallStatus: "failed" });
    expect(again.status).toBe(204);
    const [call] = await db.select().from(calls);
    expect(call?.status).toBe("completed");
    expect(await db.select().from(webhookDeliveries)).toHaveLength(1);
    expect(await otel.counter("tangerine.calls.ended", { status: "completed" })).toBe(1);
    expect(await otel.counter("tangerine.calls.ended", { status: "failed" })).toBe(0);
  });

  it("ignores non-terminal statuses and unknown calls", async () => {
    const deps = buildDeps();
    const app = buildApp(deps);
    await seedOrg(db);
    await signed(app, "/twilio/voice", voiceParams());
    expect(
      (await signed(app, "/twilio/voice/status", { CallSid: CALL_SID, CallStatus: "ringing" }))
        .status,
    ).toBe(204);
    expect(
      (await signed(app, "/twilio/voice/status", { CallSid: "CAnope", CallStatus: "completed" }))
        .status,
    ).toBe(204);
    const [call] = await db.select().from(calls);
    expect(call?.status).toBe("in_progress");
  });
});

describe("POST /twilio/voice/action", () => {
  it.each(["property", "gas"])(
    "speaks the shared %s closing completely before hanging up without a destination",
    async (emergencyType) => {
      const deps = buildDeps();
      const app = buildApp(deps);
      const { propertyId } = await seedOrg(db);
      await db
        .update(properties)
        .set({ emergencyContactPhone: null })
        .where(eq(properties.id, propertyId));
      await signed(app, "/twilio/voice", voiceParams());
      const [call] = await db.select().from(calls);
      if (!call) throw new Error("Missing call");
      const data = {
        emergencyType,
        callbackNumber: emergencyType === "property" ? "+15551234567" : null,
      };
      await deps.callStore.recordHandoff(call.id, "emergency", data);
      const response = await signed(app, "/twilio/voice/action", {
        CallSid: CALL_SID,
        SessionStatus: "ended",
        HandoffData: JSON.stringify({ reason: "resolved" }),
      });
      const xml = await response.text();
      expect(xml).toContain(`<Say>${emergencyDisposition(data, null).text}</Say><Hangup/>`);
      expect(xml).not.toContain("911");
      expect((await deps.callStore.findById(call.id))?.handoffData).toEqual(data);
      if (emergencyType === "property") expect(xml).not.toMatch(/nine one one|leave the area/i);
    },
  );

  it("returns an unfinished property callback to the relay instead of asking a question and hanging up", async () => {
    const deps = buildDeps();
    const app = buildApp(deps);
    const { propertyId } = await seedOrg(db);
    await db
      .update(properties)
      .set({ emergencyContactPhone: null })
      .where(eq(properties.id, propertyId));
    await signed(app, "/twilio/voice", voiceParams());
    const [call] = await db.select().from(calls);
    if (!call) throw new Error("Missing call");
    await deps.callStore.recordHandoff(call.id, "emergency", {
      emergencyType: "property",
      callbackNumber: null,
    });
    const response = await signed(app, "/twilio/voice/action", {
      CallSid: CALL_SID,
      SessionStatus: "ended",
      HandoffData: JSON.stringify({ reason: "resolved" }),
    });
    const xml = await response.text();
    expect(xml).toContain("<ConversationRelay");
    expect(xml).toContain("What number should the office call you back on?");
    expect(xml).not.toContain("<Hangup");
  });

  it("records only a known handoff reason from the relay's handoff data", async () => {
    const deps = buildDeps();
    const app = buildApp(deps);
    await seedOrg(db);
    await signed(app, "/twilio/voice", voiceParams());
    await signed(app, "/twilio/voice/action", {
      CallSid: CALL_SID,
      SessionStatus: "ended",
      HandoffData: JSON.stringify({ reason: "transfer_to_billing" }),
    });
    const [unknown] = await db.select({ reason: calls.handoffReason }).from(calls);
    expect(unknown?.reason).toBeNull();
    await signed(app, "/twilio/voice/action", {
      CallSid: CALL_SID,
      SessionStatus: "ended",
      HandoffData: JSON.stringify({ reason: "callback" }),
    });
    const [known] = await db.select({ reason: calls.handoffReason }).from(calls);
    expect(known?.reason).toBe("callback");
  });

  it("dials the emergency contact on an emergency handoff", async () => {
    const deps = buildDeps();
    const app = buildApp(deps);
    await seedOrg(db);
    await signed(app, "/twilio/voice", voiceParams());
    const res = await signed(app, "/twilio/voice/action", {
      CallSid: CALL_SID,
      CallStatus: "in-progress",
      SessionStatus: "ended",
      SessionDuration: "77",
      HandoffData: JSON.stringify({ reason: "emergency", summary: "gas smell" }),
    });
    expect(res.status).toBe(200);
    const xml = await res.text();
    expect(xml).toContain("<Dial>+15550009999</Dial>");
    const [call] = await db.select().from(calls);
    expect(call?.handoffReason).toBe("emergency");
    expect(call?.handoffData).toEqual({ summary: "gas smell" });
  });

  it("apologizes when the relay session failed", async () => {
    const deps = buildDeps();
    const app = buildApp(deps);
    await seedOrg(db);
    await signed(app, "/twilio/voice", voiceParams());
    const res = await signed(app, "/twilio/voice/action", {
      CallSid: CALL_SID,
      SessionStatus: "failed",
      ErrorCode: "64101",
      ErrorMessage: "websocket closed",
    });
    const xml = await res.text();
    expect(xml).toContain("<Say>");
    expect(xml).toContain("<Hangup/>");
    expect(xml).not.toContain("<Dial>");
  });

  it("hangs up politely otherwise, tolerating unparseable handoff data", async () => {
    const deps = buildDeps();
    const app = buildApp(deps);
    await seedOrg(db);
    await signed(app, "/twilio/voice", voiceParams());
    const res = await signed(app, "/twilio/voice/action", {
      CallSid: CALL_SID,
      SessionStatus: "completed",
      HandoffData: "{not json",
    });
    const xml = await res.text();
    expect(xml).toContain("<Say>Thank you. Goodbye.</Say>");
    expect(xml).toContain("<Hangup/>");
    const [call] = await db.select().from(calls);
    expect(call?.handoffReason).toBeNull();
  });
});

describe("POST /twilio/recording-status", () => {
  it("stores the recording sid and url once completed", async () => {
    const deps = buildDeps();
    const app = buildApp(deps);
    await seedOrg(db);
    await signed(app, "/twilio/voice", voiceParams());
    const inProgress = await signed(app, "/twilio/recording-status", {
      CallSid: CALL_SID,
      RecordingSid: "RE1",
      RecordingStatus: "in-progress",
    });
    expect(inProgress.status).toBe(204);
    expect((await db.select().from(calls))[0]?.recordingSid).toBeNull();

    const res = await signed(app, "/twilio/recording-status", {
      CallSid: CALL_SID,
      RecordingSid: "RE1",
      RecordingStatus: "completed",
      RecordingUrl: "https://api.twilio.com/recordings/RE1",
    });
    expect(res.status).toBe(204);
    const [call] = await db.select().from(calls).where(eq(calls.twilioCallSid, CALL_SID));
    expect(call?.recordingSid).toBe("RE1");
    expect(call?.recordingUrl).toBe("https://api.twilio.com/recordings/RE1");
  });
});
