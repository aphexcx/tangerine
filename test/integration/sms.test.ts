import { generateKeyPairSync, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import pino from "pino";
import type { Twilio } from "twilio";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, VoiceAgent } from "../../src/agent/types.js";
import { CallStore } from "../../src/calls/store.js";
import { ConversationHub } from "../../src/channels/hub.js";
import { loadConfig } from "../../src/config.js";
import {
  calls,
  channelMessages,
  smsNumbers,
  smsOptOuts,
  smsSuppressions,
} from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { resolveLineSnapshot } from "../../src/lines/config.js";
import { createMetrics } from "../../src/metrics.js";
import { createSmsAdapter } from "../../src/sms/adapter.js";
import type { SmsProvider } from "../../src/sms/types.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawPublicKey = publicKey
  .export({ format: "der", type: "spki" })
  .subarray(12)
  .toString("base64");
const FROM = "+15551234567";
const TO = "+15550001000";

type Sent = { from: string; to: string; text: string };

function fakeAgent(reply = "Thanks. What is your name and unit?"): VoiceAgent {
  return {
    async *respond(): AsyncIterable<AgentEvent> {
      yield { type: "text", delta: reply };
    },
    interrupted() {},
    noteDtmf() {},
  };
}

function fakeProvider(sendMessage: SmsProvider["sendMessage"]): SmsProvider {
  return {
    name: "telnyx",
    sendMessage,
    verifyWebhook: () => true,
    parseInbound: (body) => {
      const event = JSON.parse(body.toString()) as {
        data: { payload: { id: string; text: string } };
      };
      return {
        providerMessageId: event.data.payload.id,
        from: FROM,
        to: TO,
        text: event.data.payload.text,
        media: [],
        receivedAt: new Date(),
      };
    },
    parseDeliveryReceipt: () => null,
  };
}

async function fakeTelnyx(): Promise<{ server: Server; url: string; sent: Sent[] }> {
  const sent: Sent[] = [];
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
      const parsed = JSON.parse(body) as Sent;
      sent.push(parsed);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ data: { id: `msg_out_${sent.length}`, to: [{ status: "queued" }] } }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, url: `http://127.0.0.1:${port}`, sent };
}

type Harness = {
  deps: Deps;
  app: ReturnType<typeof createApp>;
  sms: ReturnType<typeof createSmsAdapter>;
  orgId: string;
  propertyId: string;
  numberId: string;
  sent: Sent[];
  server: Server;
};

async function harness(agent: VoiceAgent = fakeAgent(), provider?: SmsProvider): Promise<Harness> {
  const fake = await fakeTelnyx();
  const deps: Deps = {
    config: loadConfig({
      NODE_ENV: "test",
      PUBLIC_BASE_URL: "https://tangerine.example.test",
      TANGERINE_DB_PATH: TEST_DATABASE_PATH,
      ANTHROPIC_API_KEY: "test",
      TWILIO_ACCOUNT_SID: "ACtest",
      TWILIO_AUTH_TOKEN: "test",
      SMS_ENABLED: "true",
      TELNYX_API_KEY: "test-key",
      TELNYX_PUBLIC_KEY: rawPublicKey,
      TELNYX_API_BASE_URL: fake.url,
    }),
    log: pino({ level: "silent" }),
    db,
    metrics: createMetrics(),
    telemetry: null,
    anthropic: {} as unknown as Anthropic,
    twilio: {} as unknown as Twilio,
    callStore: new CallStore(db),
    voiceAgentFactory: { create: () => agent },
    triage: { run: vi.fn() },
    pmsRegistry: new Map(),
  };
  const sms = createSmsAdapter(deps, {
    retryDelaysMs: [0, 0, 0],
    ...(provider ? { provider } : {}),
  });
  const app = createApp(deps);
  sms.mount(app);
  const { orgId, propertyId } = await seedOrg(db);
  const [number] = await db
    .insert(smsNumbers)
    .values({ orgId, propertyId, e164: TO, provider: "telnyx", messagingProfileId: "profile" })
    .returning();
  if (!number) throw new Error("no sms number");
  return {
    deps,
    app,
    sms,
    orgId,
    propertyId,
    numberId: number.id,
    sent: fake.sent,
    server: fake.server,
  };
}

function inboundBody(input: { id: string; from?: string; to?: string; text: string }): string {
  return JSON.stringify({
    data: {
      event_type: "message.received",
      id: `evt_${input.id}`,
      occurred_at: new Date().toISOString(),
      payload: {
        id: input.id,
        from: { phone_number: input.from ?? FROM },
        to: [{ phone_number: input.to ?? TO }],
        text: input.text,
        media: [],
      },
    },
  });
}

async function postWebhook(
  h: Harness,
  body: string,
  opts: { timestamp?: number; signature?: string } = {},
): Promise<Response> {
  const timestamp = String(opts.timestamp ?? Math.floor(Date.now() / 1000));
  const signature =
    opts.signature ??
    sign(null, Buffer.from(`${timestamp}|${body}`), privateKey).toString("base64");
  return h.app.request("/sms/telnyx/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "telnyx-signature-ed25519": signature,
      "telnyx-timestamp": timestamp,
    },
    body,
  });
}

async function waitForReply(h: Harness, callId: string): Promise<void> {
  await h.sms.service.waitFor(callId);
  await vi.waitFor(() => expect(h.sent.length).toBeGreaterThan(0));
}

afterEach(async () => {});

describe("SMS inbound", () => {
  it("refuses a configured snapshot before accepting a message", async () => {
    const h = await harness();
    try {
      await postWebhook(h, inboundBody({ id: "configured_start", text: "Hello" }));
      const [call] = await db.select().from(calls);
      if (!call) throw new Error("Missing call");
      await waitForReply(h, call.id);
      await h.sms.drain();
      const revision = resolveLineSnapshot(undefined, h.propertyId).revision;
      await db
        .update(calls)
        .set({ sessionConfigSnapshot: JSON.stringify({ kind: "configured", revision }) })
        .where(eq(calls.id, call.id));
      const response = await postWebhook(h, inboundBody({ id: "configured_retry", text: "Hello" }));
      expect(response.status).toBe(500);
      expect(
        (await db.select().from(channelMessages)).some(
          (message) => message.providerMessageId === "configured_retry",
        ),
      ).toBe(false);
      expect(h.sent).toHaveLength(1);
    } finally {
      await h.sms.drain();
      await new Promise<void>((resolve) => h.server.close(() => resolve()));
    }
  });
  it("rejects a message on a conversation with an invalid snapshot", async () => {
    const h = await harness();
    try {
      await postWebhook(h, inboundBody({ id: "snapshot_start", text: "Hello" }));
      const [call] = await db.select().from(calls);
      await waitForReply(h, call?.id ?? "");
      await h.sms.drain();
      await db
        .update(calls)
        .set({ sessionConfigSnapshot: "{}" })
        .where(eq(calls.id, call?.id ?? ""));
      const response = await postWebhook(
        h,
        inboundBody({ id: "snapshot_retry", text: "Hello again" }),
      );
      expect(response.status).toBe(500);
      expect(
        (await db.select().from(channelMessages)).some(
          (m) => m.providerMessageId === "snapshot_retry",
        ),
      ).toBe(false);
      expect(h.sent).toHaveLength(1);
    } finally {
      await h.sms.drain();
      await new Promise<void>((resolve) => h.server.close(() => resolve()));
    }
  });
  it("rejects legacy inbound when another identity wins epoch initialization", async () => {
    const h = await harness();
    try {
      expect(
        (await postWebhook(h, inboundBody({ id: "legacy_start", text: "Hello" }))).status,
      ).toBe(200);
      const [call] = await db.select().from(calls);
      await waitForReply(h, call?.id ?? "");
      await h.sms.drain();
      await db
        .update(calls)
        .set({ identityEpoch: null })
        .where(eq(calls.id, call?.id ?? ""));
      const turnsBefore = await db.query.callTurns.findMany();
      const originalUpdate = db.update.bind(db);
      const update = vi.spyOn(db, "update").mockImplementationOnce(((
        table: Parameters<typeof db.update>[0],
      ) => {
        sqlite
          .prepare("UPDATE calls SET identity_epoch = ? WHERE id = ?")
          .run("new-subject", call?.id ?? "");
        return originalUpdate(table);
      }) as typeof db.update);
      try {
        expect(
          (await postWebhook(h, inboundBody({ id: "legacy_delayed", text: "Old subject message" })))
            .status,
        ).toBe(200);
        expect(update).toHaveBeenCalled();
      } finally {
        update.mockRestore();
      }
      await h.sms.drain();
      expect(await db.query.callTurns.findMany()).toHaveLength(turnsBefore.length);
      expect(h.sent).toHaveLength(1);
      expect(
        (await db.select().from(channelMessages)).filter(
          (m) => m.providerMessageId === "legacy_delayed",
        ),
      ).toHaveLength(0);
      expect((await db.select().from(calls))[0]?.identityEpoch).toBe("new-subject");
      await db
        .update(calls)
        .set({ identityEpoch: null })
        .where(eq(calls.id, call?.id ?? ""));
      expect(
        (await postWebhook(h, inboundBody({ id: "legacy_current", text: "Current message" })))
          .status,
      ).toBe(200);
      await h.sms.service.waitFor(call?.id ?? "");
      await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    } finally {
      await h.sms.drain();
      h.server.close();
    }
  });

  it("rejects an inbound queued under an identity that changes before enqueue", async () => {
    const h = await harness();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const enqueue = h.sms.service.enqueue.bind(h.sms.service);
    const delayed = vi.spyOn(h.sms.service, "enqueue").mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      return enqueue(...args);
    });
    try {
      const request = postWebhook(
        h,
        inboundBody({ id: "stale_ingress", text: "Old subject message" }),
      );
      await blocked;
      const [call] = await db.select().from(calls);
      await db
        .update(calls)
        .set({ identityEpoch: "new-epoch" })
        .where(eq(calls.id, call?.id ?? ""));
      release();
      expect((await request).status).toBe(200);
      await h.sms.service.waitFor(call?.id ?? "");
      await h.sms.drain();
      expect(
        await db.query.callTurns.findMany({
          where: (turn, { eq }) => eq(turn.callId, call?.id ?? ""),
        }),
      ).toHaveLength(0);
      expect(h.sent).toHaveLength(0);
    } finally {
      release();
      delayed.mockRestore();
      await h.sms.drain();
      h.server.close();
    }
  });

  it("does not persist an old reply when identity changes before the provider result", async () => {
    let resolveSend!: (result: { providerMessageId: string; status: "sent" }) => void;
    const sendResult = new Promise<{ providerMessageId: string; status: "sent" }>((resolve) => {
      resolveSend = resolve;
    });
    const sendMessage = vi.fn(() => sendResult);
    const h = await harness(fakeAgent(), fakeProvider(sendMessage));
    try {
      expect(
        (await postWebhook(h, inboundBody({ id: "pending_result", text: "Hello" }))).status,
      ).toBe(200);
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
      const [call] = await db.select().from(calls);
      await db
        .update(calls)
        .set({ identityEpoch: "new-epoch" })
        .where(eq(calls.id, call?.id ?? ""));
      resolveSend({ providerMessageId: "delivered", status: "sent" });
      await h.sms.service.waitFor(call?.id ?? "");
      await h.sms.drain();
      expect(
        (await db.select().from(channelMessages)).filter((m) => m.direction === "outbound"),
      ).toHaveLength(0);
    } finally {
      resolveSend({ providerMessageId: "delivered", status: "sent" });
      await h.sms.drain();
      h.server.close();
    }
  });

  it("sends the neutral reset reply and receives later replies under the new identity", async () => {
    let reset = false;
    const agent: VoiceAgent = {
      async *respond(): AsyncIterable<AgentEvent> {
        if (!reset) {
          reset = true;
          await db.update(calls).set({ identityEpoch: "reset-epoch" });
          yield { type: "identity_reset", epoch: "reset-epoch" };
          return;
        }
        yield { type: "text", delta: "How can I help?" };
      },
      interrupted() {},
      noteDtmf() {},
    };
    const h = await harness(agent);
    try {
      expect(
        (await postWebhook(h, inboundBody({ id: "identity_reset", text: "Wrong person" }))).status,
      ).toBe(200);
      const [call] = await db.select().from(calls);
      await waitForReply(h, call?.id ?? "");
      expect(h.sent.map((message) => message.text)).toEqual([
        "Thanks for clarifying. Could you repeat what you need help with?",
      ]);
      expect(
        (await postWebhook(h, inboundBody({ id: "after_identity_reset", text: "My sink leaks" })))
          .status,
      ).toBe(200);
      await h.sms.service.waitFor(call?.id ?? "");
      await vi.waitFor(() => expect(h.sent).toHaveLength(2));
      expect(h.sent[1]?.text).toBe("How can I help?");
    } finally {
      await h.sms.drain();
      h.server.close();
    }
  });

  it("drops a reply queued before an identity switch and sends a later reply", async () => {
    const original = ConversationHub.prototype.publish;
    let switched = false;
    let releaseSend!: () => void;
    let sendBlocked!: () => void;
    const blocked = new Promise<void>((resolve) => {
      sendBlocked = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let h: Harness;
    const publish = vi.spyOn(ConversationHub.prototype, "publish").mockImplementation(function (
      this: ConversationHub,
      callId,
      event,
    ) {
      const id = original.call(this, callId, event);
      if (event.type === "message" && !switched) {
        switched = true;
        const fence = h.deps.callStore.runWithIdentityEpoch.bind(h.deps.callStore);
        vi.spyOn(h.deps.callStore, "runWithIdentityEpoch").mockImplementationOnce(
          async (id, epoch, fn) => {
            sendBlocked();
            await gate;
            return fence(id, epoch, fn);
          },
        );
      }
      return id;
    });
    h = await harness();
    try {
      expect((await postWebhook(h, inboundBody({ id: "old_epoch", text: "Hello" }))).status).toBe(
        200,
      );
      const [call] = await db.select().from(calls);
      await h.sms.service.waitFor(call?.id ?? "");
      await blocked;
      await db
        .update(calls)
        .set({ identityEpoch: "new-epoch" })
        .where(eq(calls.id, call?.id ?? ""));
      releaseSend();
      await h.sms.drain();
      expect(switched).toBe(true);
      expect(h.sent).toHaveLength(0);
      expect(
        (await db.select().from(channelMessages)).filter((m) => m.direction === "outbound"),
      ).toHaveLength(0);

      expect(
        (await postWebhook(h, inboundBody({ id: "new_epoch", text: "Hello again" }))).status,
      ).toBe(200);
      await waitForReply(h, call?.id ?? "");
      expect(h.sent).toHaveLength(1);
    } finally {
      publish.mockRestore();
      releaseSend();
      vi.restoreAllMocks();
      await h.sms.drain();
      h.server.close();
    }
  });

  it("does not retry a reply after its identity changes", async () => {
    let resolveFirst!: (result: {
      providerMessageId: null;
      status: "failed";
      errorCode: string;
    }) => void;
    const firstResult = new Promise<{
      providerMessageId: null;
      status: "failed";
      errorCode: string;
    }>((resolve) => {
      resolveFirst = resolve;
    });
    const sendMessage = vi.fn(() => firstResult);
    const provider: SmsProvider = {
      name: "telnyx",
      sendMessage,
      verifyWebhook: () => true,
      parseInbound: (body) => {
        const event = JSON.parse(body.toString()) as {
          data: { payload: { id: string; text: string } };
        };
        return {
          providerMessageId: event.data.payload.id,
          from: FROM,
          to: TO,
          text: event.data.payload.text,
          media: [],
          receivedAt: new Date(),
        };
      },
      parseDeliveryReceipt: () => null,
    };
    const h = await harness(fakeAgent(), provider);
    try {
      expect((await postWebhook(h, inboundBody({ id: "retry_epoch", text: "Hello" }))).status).toBe(
        200,
      );
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
      const [call] = await db.select().from(calls);
      await db
        .update(calls)
        .set({ identityEpoch: "new-epoch" })
        .where(eq(calls.id, call?.id ?? ""));
      resolveFirst({ providerMessageId: null, status: "failed", errorCode: "network_error" });
      await h.sms.service.waitFor(call?.id ?? "");
      await h.sms.drain();
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(
        (await db.select().from(channelMessages)).filter((m) => m.direction === "outbound"),
      ).toHaveLength(0);
    } finally {
      resolveFirst({ providerMessageId: null, status: "failed", errorCode: "network_error" });
      await h.sms.drain();
      h.server.close();
    }
  });

  it("creates a text call, persists both turns and sends the reply", async () => {
    const h = await harness();
    try {
      const res = await postWebhook(h, inboundBody({ id: "msg_1", text: "My sink leaks." }));
      expect(res.status).toBe(200);
      const [call] = await db.select().from(calls).where(eq(calls.channel, "sms"));
      expect(call).toMatchObject({
        channel: "sms",
        provider: "telnyx",
        smsNumberId: h.numberId,
        fromNumber: FROM,
        toNumber: TO,
      });
      await waitForReply(h, call?.id ?? "");
      expect(h.sent[0]).toMatchObject({
        from: TO,
        to: FROM,
        text: "Thanks. What is your name and unit?",
      });
      await vi.waitFor(
        async () => {
          const rows = await db
            .select()
            .from(channelMessages)
            .where(eq(channelMessages.callId, call?.id ?? ""));
          expect(rows.map((m) => m.direction).sort()).toEqual(["inbound", "outbound"]);
        },
        { timeout: 5_000 },
      );
    } finally {
      h.server.close();
    }
  });

  it("keeps a ledger row for a reply whose send failed before the provider assigned an id", async () => {
    const provider: SmsProvider = {
      name: "telnyx",
      sendMessage: async () => ({
        providerMessageId: null,
        status: "failed" as const,
        errorCode: "network_error",
      }),
      verifyWebhook: () => true,
      parseInbound: (body) => {
        const event = JSON.parse(body.toString()) as {
          data: { payload: { id: string; text: string } };
        };
        return {
          providerMessageId: event.data.payload.id,
          from: FROM,
          to: TO,
          text: event.data.payload.text,
          media: [],
          receivedAt: new Date(),
        };
      },
      parseDeliveryReceipt: () => null,
    };
    const h = await harness(fakeAgent(), provider);
    try {
      const res = await postWebhook(h, inboundBody({ id: "msg_unsent", text: "My sink leaks." }));
      expect(res.status).toBe(200);
      await vi.waitFor(
        async () => {
          const outbound = await db
            .select()
            .from(channelMessages)
            .where(eq(channelMessages.direction, "outbound"));
          expect(outbound).toEqual([
            expect.objectContaining({
              providerMessageId: null,
              status: "failed",
              errorCode: "network_error",
              localId: expect.any(String),
            }),
          ]);
        },
        { timeout: 5_000 },
      );
    } finally {
      h.server.close();
    }
  });

  it("rejects a bad signature and ignores an unknown number", async () => {
    const h = await harness();
    try {
      const body = inboundBody({ id: "msg_bad", text: "Hello" });
      expect((await postWebhook(h, body, { signature: "bad" })).status).toBe(401);
      expect((await postWebhook(h, body, { timestamp: 1 })).status).toBe(401);
      expect(await db.select().from(calls)).toHaveLength(0);

      const unknown = await postWebhook(
        h,
        inboundBody({ id: "msg_unknown", to: "+15559999999", text: "Hello" }),
      );
      expect(unknown.status).toBe(200);
      expect(await db.select().from(calls)).toHaveLength(0);
    } finally {
      h.server.close();
    }
  });

  it("deduplicates a replayed provider message id", async () => {
    const h = await harness();
    try {
      const body = inboundBody({ id: "msg_dup", text: "My sink leaks." });
      expect((await postWebhook(h, body)).status).toBe(200);
      const [call] = await db.select().from(calls);
      await waitForReply(h, call?.id ?? "");
      const before = h.sent.length;
      expect((await postWebhook(h, body)).status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(h.sent).toHaveLength(before);
      const turns = await db.query.callTurns.findMany({
        where: (t, { eq }) => eq(t.callId, call?.id ?? ""),
      });
      expect(turns.filter((t) => t.role === "caller")).toHaveLength(1);
    } finally {
      h.server.close();
    }
  });
});

describe("SMS keywords and opt-out", () => {
  it("does not replay an old START after a newer STOP", async () => {
    const h = await harness();
    try {
      const start = inboundBody({ id: "replayed_start", text: "START" });
      await postWebhook(h, start);
      await postWebhook(h, inboundBody({ id: "new_stop", text: "STOP" }));
      await postWebhook(h, start);
      expect((await db.select().from(smsSuppressions))[0]?.status).toBe("opted_out");
      expect((await db.select().from(smsOptOuts))[0]?.status).toBe("opted_out");
      expect(h.sent).toHaveLength(2);
    } finally {
      h.server.close();
    }
  });

  it("deduplicates concurrent keyword deliveries and old STOP replays", async () => {
    const h = await harness();
    try {
      const stop = inboundBody({ id: "replayed_stop", text: "STOP" });
      const results = await Promise.all([postWebhook(h, stop), postWebhook(h, stop)]);
      expect(results.map((result) => result.status)).toEqual([200, 200]);
      expect(h.sent).toHaveLength(1);
      await postWebhook(h, inboundBody({ id: "new_start", text: "START" }));
      await postWebhook(h, stop);
      expect((await db.select().from(smsSuppressions))[0]?.status).toBe("opted_in");
      expect((await db.select().from(smsOptOuts))[0]?.status).toBe("opted_in");
      expect(h.sent).toHaveLength(2);
    } finally {
      h.server.close();
    }
  });

  it("rolls back both consent scopes if the second write fails", async () => {
    const h = await harness();
    try {
      sqlite.exec(
        "CREATE TRIGGER fail_opt_out BEFORE INSERT ON sms_opt_outs BEGIN SELECT RAISE(ABORT, 'test failure'); END",
      );
      expect((await postWebhook(h, inboundBody({ id: "failed_stop", text: "STOP" }))).status).toBe(
        500,
      );
      expect(await db.select().from(smsSuppressions)).toHaveLength(0);
      expect(await db.select().from(smsOptOuts)).toHaveLength(0);
      sqlite.exec("DROP TRIGGER fail_opt_out");
      expect((await postWebhook(h, inboundBody({ id: "failed_stop", text: "STOP" }))).status).toBe(
        200,
      );
      expect((await db.select().from(smsSuppressions))[0]?.status).toBe("opted_out");
      expect((await db.select().from(smsOptOuts))[0]?.status).toBe("opted_out");
    } finally {
      sqlite.exec("DROP TRIGGER IF EXISTS fail_opt_out");
      h.server.close();
    }
  });

  it("rechecks consent before retrying a failed send", async () => {
    let h: Harness;
    const sendMessage = vi.fn(async (input: { text: string }) => {
      if (input.text.includes("unsubscribed")) {
        return { providerMessageId: "stop_confirmation", status: "sent" as const };
      }
      expect(
        (await postWebhook(h, inboundBody({ id: "stop_during_retry", text: "STOP" }))).status,
      ).toBe(200);
      return { providerMessageId: null, status: "failed" as const, errorCode: "network_error" };
    });
    const provider: SmsProvider = {
      name: "telnyx",
      sendMessage,
      verifyWebhook: () => true,
      parseInbound: (body) => {
        const event = JSON.parse(body.toString()) as {
          data: { payload: { id: string; text: string } };
        };
        return {
          providerMessageId: event.data.payload.id,
          from: FROM,
          to: TO,
          text: event.data.payload.text,
          media: [],
          receivedAt: new Date(),
        };
      },
      parseDeliveryReceipt: () => null,
    };
    h = await harness(fakeAgent(), provider);
    try {
      expect((await postWebhook(h, inboundBody({ id: "retry_help", text: "HELP" }))).status).toBe(
        200,
      );
      expect(sendMessage).toHaveBeenCalledTimes(2);
      expect(sendMessage.mock.calls.map(([input]) => input.text)).toEqual([
        expect.stringContaining("For help"),
        expect.stringContaining("unsubscribed"),
      ]);
      expect((await db.select().from(smsSuppressions))[0]?.status).toBe("opted_out");
      expect((await db.select().from(smsOptOuts))[0]?.status).toBe("opted_out");
    } finally {
      h.server.close();
    }
  });

  it("records STOP organization-wide and suppresses later messages", async () => {
    const h = await harness();
    try {
      expect((await postWebhook(h, inboundBody({ id: "msg_stop", text: "STOP" }))).status).toBe(
        200,
      );
      await vi.waitFor(() => expect(h.sent.length).toBe(1));
      expect(h.sent[0]?.text).toContain("unsubscribed");
      const [suppression] = await db.select().from(smsSuppressions);
      const [optOut] = await db.select().from(smsOptOuts);
      expect(suppression).toMatchObject({ orgId: h.orgId, e164: FROM, status: "opted_out" });
      expect(optOut).toMatchObject({ smsNumberId: h.numberId, e164: FROM, status: "opted_out" });
      expect(await db.select().from(calls)).toHaveLength(0);

      expect(
        (await postWebhook(h, inboundBody({ id: "msg_after_stop", text: "Hello?" }))).status,
      ).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(h.sent).toHaveLength(1);
      expect(await db.select().from(calls)).toHaveLength(0);
    } finally {
      h.server.close();
    }
  });

  it("closes the open conversation on STOP and stops further replies", async () => {
    const h = await harness();
    try {
      expect(
        (await postWebhook(h, inboundBody({ id: "msg_before_stop", text: "My sink leaks." })))
          .status,
      ).toBe(200);
      const [call] = await db.select().from(calls);
      await waitForReply(h, call?.id ?? "");
      const before = h.sent.length;
      expect(
        (await postWebhook(h, inboundBody({ id: "msg_stop_open", text: "STOP" }))).status,
      ).toBe(200);
      await vi.waitFor(() => expect(h.sent.length).toBe(before + 1));
      const [closed] = await db
        .select()
        .from(calls)
        .where(eq(calls.id, call?.id ?? ""));
      expect(closed?.status).toBe("completed");
      expect(
        (await postWebhook(h, inboundBody({ id: "msg_after_stop_open", text: "Hello?" }))).status,
      ).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(h.sent).toHaveLength(before + 1);
    } finally {
      h.server.close();
    }
  });

  it("handles HELP and START", async () => {
    const h = await harness();
    try {
      expect((await postWebhook(h, inboundBody({ id: "msg_help", text: "HELP" }))).status).toBe(
        200,
      );
      await vi.waitFor(() => expect(h.sent.length).toBe(1));
      expect(h.sent[0]?.text).toContain("For help");
      expect((await postWebhook(h, inboundBody({ id: "msg_start", text: "START" }))).status).toBe(
        200,
      );
      await vi.waitFor(() => expect(h.sent.length).toBe(2));
      expect(h.sent[1]?.text).toContain("resubscribed");
      const [suppression] = await db.select().from(smsSuppressions);
      expect(suppression?.status).toBe("opted_in");
    } finally {
      h.server.close();
    }
  });

  it("never rate limits STOP", async () => {
    const h = await harness();
    try {
      for (let i = 0; i < 10; i += 1) {
        expect(
          (await postWebhook(h, inboundBody({ id: `msg_help_${i}`, text: "HELP" }))).status,
        ).toBe(200);
      }
      await vi.waitFor(() => expect(h.sent.length).toBe(10));
      expect(
        (await postWebhook(h, inboundBody({ id: "msg_stop_after_help", text: "STOP" }))).status,
      ).toBe(200);
      await vi.waitFor(() => expect(h.sent.length).toBe(11));
      const [suppression] = await db.select().from(smsSuppressions);
      expect(suppression?.status).toBe("opted_out");
    } finally {
      h.server.close();
    }
  });

  it("allows START to resubscribe after STOP", async () => {
    const h = await harness();
    try {
      expect(
        (await postWebhook(h, inboundBody({ id: "msg_stop_start", text: "STOP" }))).status,
      ).toBe(200);
      await vi.waitFor(() => expect(h.sent.length).toBe(1));
      const [stopped] = await db.select().from(smsSuppressions);
      expect(stopped?.status).toBe("opted_out");
      expect(
        (await postWebhook(h, inboundBody({ id: "msg_start_again", text: "START" }))).status,
      ).toBe(200);
      await vi.waitFor(() => expect(h.sent.length).toBe(2));
      expect(h.sent[1]?.text).toContain("resubscribed");
      const [started] = await db.select().from(smsSuppressions);
      expect(started?.status).toBe("opted_in");
    } finally {
      h.server.close();
    }
  });

  it("applies an organization-level opt-out across numbers", async () => {
    const h = await harness();
    try {
      const [second] = await db
        .insert(smsNumbers)
        .values({
          orgId: h.orgId,
          propertyId: h.propertyId,
          e164: "+15550002000",
          provider: "telnyx",
        })
        .returning();
      expect(second).toBeDefined();
      await db.insert(smsSuppressions).values({
        orgId: h.orgId,
        e164: FROM,
        status: "opted_out",
        source: "test",
      });
      expect(
        (await postWebhook(h, inboundBody({ id: "msg_other", to: "+15550002000", text: "Hello" })))
          .status,
      ).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(h.sent).toHaveLength(0);
      expect(await db.select().from(calls)).toHaveLength(0);
    } finally {
      h.server.close();
    }
  });
});

describe("SMS delivery receipts and rate limits", () => {
  it("updates an outbound message from a finalized receipt", async () => {
    const h = await harness();
    try {
      expect(
        (await postWebhook(h, inboundBody({ id: "msg_receipt", text: "My sink leaks." }))).status,
      ).toBe(200);
      const [call] = await db.select().from(calls);
      await waitForReply(h, call?.id ?? "");
      const [outbound] = await vi.waitFor(
        async () => {
          const rows = await db
            .select()
            .from(channelMessages)
            .where(eq(channelMessages.direction, "outbound"));
          expect(rows).toHaveLength(1);
          return rows;
        },
        { timeout: 5_000 },
      );
      const body = JSON.stringify({
        data: {
          event_type: "message.finalized",
          payload: { id: outbound?.providerMessageId, to: [{ status: "delivered" }] },
        },
      });
      expect((await postWebhook(h, body)).status).toBe(200);
      const [updated] = await db
        .select()
        .from(channelMessages)
        .where(eq(channelMessages.id, outbound?.id ?? ""));
      expect(updated?.status).toBe("delivered");
    } finally {
      h.server.close();
    }
  });

  it("stops replying after the per-sender minute limit", async () => {
    const h = await harness();
    try {
      for (let i = 0; i < 31; i += 1) {
        expect(
          (await postWebhook(h, inboundBody({ id: `msg_rate_${i}`, text: `Message ${i}` }))).status,
        ).toBe(200);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(h.sent.length).toBeLessThanOrEqual(30);
    } finally {
      h.server.close();
    }
  });
});
