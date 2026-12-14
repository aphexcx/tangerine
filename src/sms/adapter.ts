import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { ConversationHub } from "../channels/hub.js";
import { splitReply } from "../channels/output.js";
import { TextConversationService } from "../channels/service.js";
import { closeTextConversation } from "../channels/store.js";
import { profileFor } from "../channels/types.js";
import { RateLimiter } from "../channels/web/rate-limit.js";
import { type Call, calls, channelMessages, type SmsNumber } from "../db/schema.js";
import type { Deps } from "../deps.js";
import type { Env } from "../http/app.js";
import { configuredSession } from "../lines/config.js";
import { isSuspended, SUSPENDED_TEXT_MESSAGE } from "../service-state.js";
import { GATEWAY_SIGNATURE_HEADER, verifyGatewaySignature } from "../webhooks/gateway-signature.js";
import {
  claimInbound,
  findOpenSmsCall,
  findSmsNumber,
  optOutStatus,
  recordInboundMessage,
  recordOutboundMessage,
  suppressionStatus,
  updateMessageStatus,
  upsertOptOut,
  upsertSuppression,
} from "./store.js";
import { TelnyxProvider } from "./telnyx.js";
import type { InboundSms, SendResult, SmsProvider } from "./types.js";

const STOP_KEYWORDS = new Set([
  "STOP",
  "STOPALL",
  "UNSUBSCRIBE",
  "CANCEL",
  "QUIT",
  "END",
  "OPT OUT",
  "OPT-OUT",
]);
const LIFE_SAFETY = /\b(gas|fire|smoke|carbon monoxide|flood|sewage|no heat|no power|sparking)\b/i;
const STOP_REPLY =
  "You have been unsubscribed from these messages. Reply START to resubscribe. If this is an emergency, call 911.";
const HELP_REPLY = "For help with maintenance requests, contact the office. Reply STOP to opt out.";
const START_REPLY = "You are resubscribed. Text us your maintenance request.";

export type SmsAdapterOptions = {
  provider?: SmsProvider;
  retryDelaysMs?: number[];
};

function isRetryable(errorCode: string): boolean {
  return errorCode === "network_error" || errorCode.startsWith("429") || /^5\d\d$/.test(errorCode);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function headerRecord(headers: Headers): Record<string, string> {
  return Object.fromEntries(headers.entries());
}

export function createSmsAdapter(
  deps: Deps,
  options: SmsAdapterOptions = {},
): {
  channel: "sms";
  provider: "telnyx";
  mount(app: { route: (path: string, app: Hono<Env>) => void }): void;
  run(signal: AbortSignal): Promise<void>;
  service: TextConversationService;
  drain(): Promise<void>;
} {
  const log = deps.log.child({ module: "sms" });
  const provider =
    options.provider ??
    new TelnyxProvider({
      apiKey: deps.config.TELNYX_API_KEY,
      publicKey: deps.config.TELNYX_PUBLIC_KEY,
      messagingProfileId: deps.config.TELNYX_MESSAGING_PROFILE_ID,
      apiBaseUrl: deps.config.TELNYX_API_BASE_URL,
    });
  const hub = new ConversationHub();
  const service = new TextConversationService({
    db: deps.db,
    log,
    callStore: deps.callStore,
    voiceAgentFactory: deps.voiceAgentFactory,
    hub,
    async onIdentityReset(callId, epoch, line) {
      const call = await deps.callStore.findById(callId);
      if (!call) return;
      const resource = new AsyncResource("sms-identity-reset");
      try {
        await deps.callStore.runWithIdentityEpoch(callId, epoch, () => {
          const current = { ...call, identityEpoch: epoch };
          subscribe(current, true, resource);
          resource.runInAsyncScope(() => track(sendReply(current, line)));
        });
      } catch (err) {
        if (!(err instanceof Error) || err.message !== "Identity epoch mismatch") throw err;
      }
    },
  });
  const limiter = new RateLimiter();
  const subscriptions = new Map<
    string,
    { epoch: Call["identityEpoch"]; unsubscribe: () => void }
  >();
  const inFlight = new Set<Promise<void>>();
  const retryDelays = options.retryDelaysMs ?? [1_000, 4_000, 15_000];

  function track(promise: Promise<void>): void {
    inFlight.add(promise);
    void promise.finally(() => inFlight.delete(promise));
  }

  async function isSuppressed(number: SmsNumber, to: string): Promise<boolean> {
    return (
      (await suppressionStatus(deps.db, number.orgId, to)) === "opted_out" ||
      (await optOutStatus(deps.db, number.id, to)) === "opted_out"
    );
  }

  async function sendWithRetry(
    number: SmsNumber,
    to: string,
    text: string,
    call: Call | null,
    options: { allowOptedOut?: boolean } = {},
  ): Promise<SendResult> {
    if ((await isSuppressed(number, to)) && !options.allowOptedOut) {
      return { providerMessageId: null, status: "failed", errorCode: "opted_out" };
    }
    let last: SendResult = { providerMessageId: null, status: "failed", errorCode: "not_sent" };
    const localId = randomUUID();
    if (deps.config.SMS_DRY_RUN) {
      log.info("sms dry run");
    }
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      if ((await isSuppressed(number, to)) && !options.allowOptedOut) {
        last = { providerMessageId: null, status: "failed", errorCode: "opted_out" };
        break;
      }
      const send = () => ({
        result: deps.config.SMS_DRY_RUN
          ? Promise.resolve({ providerMessageId: localId, status: "sent" } as SendResult)
          : provider.sendMessage({
              from: number.e164,
              to,
              text,
              ...(number.messagingProfileId
                ? { messagingProfileId: number.messagingProfileId }
                : {}),
              idempotencyKey: localId,
            }),
      });
      try {
        if (call && !call.identityEpoch) {
          return {
            providerMessageId: null,
            status: "failed",
            errorCode: "identity_epoch_mismatch",
          };
        }
        const pending = call
          ? await deps.callStore.runWithIdentityEpoch(call.id, call.identityEpoch as string, send)
          : send();
        last = await pending.result;
      } catch (err) {
        if (err instanceof Error && err.message === "Identity epoch mismatch") {
          return {
            providerMessageId: null,
            status: "failed",
            errorCode: "identity_epoch_mismatch",
          };
        }
        throw err;
      }
      if (last.status !== "failed") break;
      if (!isRetryable(last.errorCode) || attempt === retryDelays.length) break;
      await sleep(retryDelays[attempt] ?? 0);
    }
    if (call && (last.status !== "failed" || last.errorCode !== "opted_out")) {
      const recorded = await deps.db.transaction(async (tx) => {
        const [current] = await tx
          .select({ epoch: calls.identityEpoch })
          .from(calls)
          .where(eq(calls.id, call.id));
        if (!call.identityEpoch || current?.epoch !== call.identityEpoch) return false;
        await recordOutboundMessage(tx, {
          localId,
          callId: call.id,
          orgId: call.orgId,
          provider: "telnyx",
          providerMessageId: last.providerMessageId,
          fromNumber: number.e164,
          toNumber: to,
          body: text,
          status: last.status === "failed" ? "failed" : last.status,
          errorCode: last.status === "failed" ? last.errorCode : null,
        });
        return true;
      });
      if (!recorded) {
        log.warn({ callId: call.id, reason: "identity_epoch_mismatch" }, "sms reply rejected");
        return { providerMessageId: null, status: "failed", errorCode: "identity_epoch_mismatch" };
      }
    }
    if (last.status === "failed") {
      log.warn("sms send failed");
    }
    return last;
  }

  async function sendReply(call: Call, text: string): Promise<void> {
    const number = await findSmsNumber(deps.db, call.toNumber ?? "");
    if (!number) {
      log.warn({ callId: call.id }, "sms reply has no number mapping");
      return;
    }
    const chunks = splitReply(text, profileFor("sms"));
    let failed = false;
    for (const chunk of chunks) {
      if (await isSuppressed(number, call.fromNumber ?? "")) return;
      const result = await sendWithRetry(number, call.fromNumber ?? "", chunk, call);
      if (result.status === "failed" && result.errorCode === "identity_epoch_mismatch") return;
      if (result.status === "failed" && result.errorCode !== "opted_out") failed = true;
    }
    if (failed) {
      try {
        await deps.callStore.appendTurn(
          call.id,
          {
            role: "system",
            content: "One or more SMS reply segments were not delivered.",
          },
          undefined,
          call.identityEpoch ?? "",
        );
      } catch (err) {
        if (!(err instanceof Error) || err.message !== "Identity epoch mismatch") throw err;
      }
    }
  }

  function subscribe(
    call: Call,
    force = false,
    resource = new AsyncResource("sms-subscription"),
  ): void {
    const previous = subscriptions.get(call.id);
    if (!force && previous?.epoch === call.identityEpoch) return;
    previous?.unsubscribe();
    const unsubscribe = hub.subscribe(call.id, hub.lastEventId(call.id), (item) => {
      const event = item.event;
      if (event.type !== "message") return;
      resource.runInAsyncScope(() => track(sendReply(call, event.text)));
    });
    subscriptions.set(call.id, { epoch: call.identityEpoch, unsubscribe });
  }

  async function handleKeyword(
    number: SmsNumber,
    inbound: InboundSms,
    keyword: string,
  ): Promise<boolean> {
    if (STOP_KEYWORDS.has(keyword)) {
      const open = await findOpenSmsCall(deps.db, number.id, inbound.from);
      if (open) {
        try {
          await service.stop(open.id);
        } catch {
          log.warn({ callId: open.id }, "sms stop did not finish the in-flight turn");
        }
        await closeTextConversation(deps.db, open.id).catch(() => {
          log.error({ callId: open.id }, "sms stop did not close the conversation");
        });
        subscriptions.get(open.id)?.unsubscribe();
        subscriptions.delete(open.id);
      }
      await sendWithRetry(number, inbound.from, STOP_REPLY, null, { allowOptedOut: true });
      log.info({ orgId: number.orgId, source: "stop" }, "sms opt-out recorded");
      return true;
    }
    if (keyword === "START") {
      await sendWithRetry(number, inbound.from, START_REPLY, null);
      return true;
    }
    if (keyword === "HELP") {
      await sendWithRetry(number, inbound.from, HELP_REPLY, null);
      return true;
    }
    return false;
  }

  async function handleInbound(inbound: InboundSms): Promise<void> {
    const number = await findSmsNumber(deps.db, inbound.to);
    if (!number) {
      log.warn("sms webhook for an unconfigured number");
      return;
    }
    const keyword = inbound.text
      .trim()
      .toUpperCase()
      .replace(/[.!?]+$/, "");
    if (STOP_KEYWORDS.has(keyword) || keyword === "START" || keyword === "HELP") {
      const claimed = await deps.db.transaction(async (tx) => {
        if (!(await claimInbound(tx, inbound.providerMessageId))) return false;
        if (STOP_KEYWORDS.has(keyword) || keyword === "START") {
          const status = keyword === "START" ? "opted_in" : "opted_out";
          await upsertSuppression(tx, {
            orgId: number.orgId,
            e164: inbound.from,
            status,
            source: "keyword",
          });
          await upsertOptOut(tx, {
            smsNumberId: number.id,
            e164: inbound.from,
            status,
            source: "keyword",
          });
        }
        return true;
      });
      if (!claimed) return;
    }
    if (STOP_KEYWORDS.has(keyword) || keyword === "START") {
      if (await handleKeyword(number, inbound, keyword)) return;
    }
    if (keyword === "HELP") {
      if (!limiter.take(`keywords:${inbound.from}`, 10, 60_000)) {
        log.warn("sms keyword rate limited");
        return;
      }
      if (await handleKeyword(number, inbound, keyword)) return;
    }
    if ((await suppressionStatus(deps.db, number.orgId, inbound.from)) === "opted_out") {
      if (LIFE_SAFETY.test(inbound.text)) {
        log.error({ orgId: number.orgId }, "life-safety text from opted-out number");
      }
      return;
    }
    if ((await optOutStatus(deps.db, number.id, inbound.from)) === "opted_out") return;

    if (!limiter.take(`sender:${inbound.from}`, 30, 60_000)) {
      log.warn("sms sender rate limited");
      return;
    }
    if (!limiter.take(`number:${number.id}`, 1_000, 24 * 60 * 60_000)) {
      log.warn({ numberId: number.id }, "sms number daily limit reached");
      return;
    }

    let call = await findOpenSmsCall(deps.db, number.id, inbound.from);
    if (call && Date.now() - call.startedAt.getTime() > profileFor("sms").session.maxDurationMs) {
      await closeTextConversation(deps.db, call.id);
      call = null;
    }
    if (!call && isSuspended(deps.config)) {
      await sendWithRetry(number, inbound.from, SUSPENDED_TEXT_MESSAGE, null);
      log.info(
        { orgId: number.orgId },
        "suspended inbound sms answered with the unavailable message",
      );
      return;
    }
    let created = false;
    if (!call) {
      try {
        call = await deps.callStore.createTextCall({
          orgId: number.orgId,
          propertyId: number.propertyId,
          provider: "telnyx",
          providerCallId: randomUUID(),
          channel: "sms",
          smsNumberId: number.id,
          fromNumber: inbound.from,
          toNumber: inbound.to,
        });
        created = true;
      } catch (err) {
        call = await findOpenSmsCall(deps.db, number.id, inbound.from);
        if (!call) throw err;
      }
    }
    try {
      call = await deps.callStore.recoverSessionInitialization(call);
      await deps.callStore.assertSessionReady(call);
      if (configuredSession(call.sessionConfigSnapshot, call.propertyId)) {
        throw new Error("Configured lines are not available");
      }
    } catch (err) {
      log.error(
        {
          callId: call.id,
          channel: "sms",
          reason:
            err instanceof Error && err.message === "Session initialization incomplete"
              ? "initialization_incomplete"
              : "invalid_or_unavailable",
        },
        "session configuration unavailable",
      );
      throw err;
    }
    let epoch = call.identityEpoch;
    if (epoch === null) {
      epoch = randomUUID();
      const [initialized] = await deps.db
        .update(calls)
        .set({ identityEpoch: epoch })
        .where(and(eq(calls.id, call.id), isNull(calls.identityEpoch)))
        .returning({ id: calls.id });
      if (!initialized) return;
    }
    if (!epoch) return;
    try {
      await deps.callStore.runWithIdentityEpoch(
        call.id,
        epoch,
        () => undefined,
        call.sessionConfigSnapshot,
      );
    } catch {
      return;
    }
    const recorded = await deps.db.transaction(async (tx) => {
      const [current] = await tx
        .select({ epoch: calls.identityEpoch })
        .from(calls)
        .where(eq(calls.id, call.id));
      if (!epoch || current?.epoch !== epoch) return undefined;
      if (!(await claimInbound(tx, inbound.providerMessageId))) return null;
      return recordInboundMessage(tx, {
        localId: randomUUID(),
        callId: call.id,
        orgId: call.orgId,
        provider: "telnyx",
        providerMessageId: inbound.providerMessageId,
        fromNumber: inbound.from,
        toNumber: inbound.to,
        body: inbound.text,
        media: inbound.media,
      });
    });
    if (recorded === undefined) return;
    if (!recorded) {
      if (created) {
        const existing = await deps.db.query.channelMessages.findFirst({
          where: eq(channelMessages.callId, call.id),
        });
        if (!existing) await closeTextConversation(deps.db, call.id);
      }
      return;
    }
    const resource = new AsyncResource("sms-subscription");
    try {
      await deps.callStore.runWithIdentityEpoch(call.id, epoch, () =>
        subscribe({ ...call, identityEpoch: epoch }, false, resource),
      );
    } catch (err) {
      if (err instanceof Error && err.message === "Identity epoch mismatch") return;
      throw err;
    }
    await service.enqueue(call.id, inbound.text, epoch).catch(() => {
      log.warn({ callId: call?.id }, "sms message was not accepted");
    });
  }

  function createRoutes(): Hono<Env> {
    const app = new Hono<Env>();
    app.post("/telnyx/webhook", async (c) => {
      const rawBody = Buffer.from(await c.req.arrayBuffer());
      const trusted =
        deps.config.WEBHOOK_TRUST_MODE === "gateway"
          ? verifyGatewaySignature(
              rawBody,
              deps.config.SMS_GATEWAY_WEBHOOK_SECRET,
              c.req.header(GATEWAY_SIGNATURE_HEADER),
            )
          : provider.verifyWebhook(headerRecord(c.req.raw.headers), rawBody);
      if (!trusted) {
        return c.json({ error: { code: "invalid_signature", message: "invalid signature" } }, 401);
      }
      const inbound = provider.parseInbound(rawBody);
      if (inbound) {
        await handleInbound(inbound);
        return c.json({ received: true });
      }
      const receipt = provider.parseDeliveryReceipt(rawBody);
      if (receipt) {
        await updateMessageStatus(
          deps.db,
          provider.name,
          receipt.providerMessageId,
          receipt.status,
          receipt.errorCode,
        );
        return c.json({ received: true });
      }
      return c.json({ received: true });
    });
    return app;
  }

  return {
    channel: "sms",
    provider: "telnyx",
    mount(app) {
      app.route("/sms", createRoutes());
    },
    async run() {
      return undefined;
    },
    service,
    async drain() {
      await Promise.all([...inFlight]);
      for (const { unsubscribe } of subscriptions.values()) unsubscribe();
      subscriptions.clear();
    },
  };
}
