import { type Context, Hono } from "hono";
import { z } from "zod";
import { emergencyDisposition } from "../agent/emergency.js";
import type { HandoffReason } from "../agent/types.js";
import { recordingDisclosure, withDisclosure } from "../calls/disclosure.js";
import { callStatusFromTwilio } from "../calls/state.js";
import type { TriageStatus } from "../db/schema.js";
import type { Deps } from "../deps.js";
import { badRequest } from "../http/errors.js";
import type { CallerRecognition } from "../integrations/pms/recognition.js";
import { configuredSession } from "../lines/config.js";
import { countCallEnded } from "../metrics.js";
import { isSuspended, SUSPENDED_VOICE_MESSAGE } from "../service-state.js";
import { HANDOFF_REASONS } from "../telemetry/catalog.js";
import { logTriageTransition } from "../triage/transition-log.js";
import { enqueueCallCompleted } from "../webhooks/enqueue.js";
import { ConnectActionParams } from "./relay/protocol.js";
import { mintRelayToken } from "./relay/token.js";
import { type TwilioWebhookEnv, twilioWebhookAuth } from "./signature.js";
import { apologyTwiml, dialTwiml, hangupTwiml, relayTwiml, unknownNumberTwiml } from "./twiml.js";

export const VOICE_ACTION_PATH = "/twilio/voice/action";

const VoiceParams = z.object({
  CallSid: z.string().min(1),
  From: z.string().min(1),
  To: z.string().min(1),
});

const StatusParams = z.object({
  CallSid: z.string().min(1),
  CallStatus: z.string().min(1),
  CallDuration: z.string().optional(),
});

const RecordingStatusParams = z.object({
  CallSid: z.string().min(1),
  RecordingSid: z.string().min(1),
  RecordingStatus: z.string().min(1),
  RecordingUrl: z.string().optional(),
});

const HandoffData = z.object({ reason: z.enum(HANDOFF_REASONS) }).loose();

function parseHandoffData(
  raw: string | undefined,
): { reason: HandoffReason; data: Record<string, unknown> } | null {
  if (raw === undefined || raw === "") return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = HandoffData.safeParse(json);
  if (!parsed.success) return null;
  const { reason, ...data } = parsed.data;
  return { reason, data };
}

function twiml(c: Context, xml: string) {
  return c.body(xml, 200, { "content-type": "text/xml" });
}

function welcomeGreeting(propertyName: string, recognition: CallerRecognition): string {
  return recognition.tier === "recognized"
    ? `Thanks for calling the maintenance line for ${propertyName}. Is this ${recognition.firstName}?`
    : `Thanks for calling the maintenance line for ${propertyName}. What can I help you with?`;
}

function durationSeconds(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function createTwilioRoutes(deps: Deps): Hono<TwilioWebhookEnv> {
  const log = deps.log.child({ module: "twilio" });
  const routes = new Hono<TwilioWebhookEnv>();

  routes.post(
    "/*",
    twilioWebhookAuth({
      authToken: deps.config.TWILIO_AUTH_TOKEN,
      publicBaseUrl: deps.config.PUBLIC_BASE_URL,
      validate: deps.config.TWILIO_VALIDATE_SIGNATURES,
      log,
    }),
  );

  routes.post("/voice", async (c) => {
    const parsed = VoiceParams.safeParse(c.get("twilioParams"));
    if (!parsed.success) throw badRequest("invalid voice webhook", parsed.error.issues);
    const { CallSid, From, To } = parsed.data;
    if (isSuspended(deps.config)) {
      const property = await deps.callStore.findPropertyByPhone(To);
      const disclosure = property ? await recordingDisclosure(deps.db, property.orgId) : null;
      log.info(
        { callSid: CallSid },
        "suspended inbound call answered with the unavailable message",
      );
      return twiml(c, hangupTwiml(withDisclosure(SUSPENDED_VOICE_MESSAGE, disclosure)));
    }
    const property = await deps.callStore.findPropertyByPhone(To);
    if (!property) {
      log.warn({ callSid: CallSid, to: To }, "call to unknown number");
      return twiml(c, unknownNumberTwiml());
    }
    const call = await deps.callStore.createInbound({
      orgId: property.orgId,
      propertyId: property.id,
      twilioCallSid: CallSid,
      fromNumber: From,
      toNumber: To,
    });
    try {
      await deps.callStore.assertSessionReady(call);
      if (configuredSession(call.sessionConfigSnapshot, call.propertyId)) {
        throw new Error("Configured lines are not available");
      }
    } catch (err) {
      log.error(
        {
          callId: call.id,
          provider: "twilio",
          reason:
            err instanceof Error && err.message === "Session initialization incomplete"
              ? "initialization_incomplete"
              : "invalid_or_unavailable",
        },
        "session configuration unavailable",
      );
      throw err;
    }
    if (call.inserted) {
      log.info(
        { callSid: CallSid, callId: call.id, propertyId: property.id, from: null, to: call.status },
        "call started",
      );
    } else {
      log.info({ callSid: CallSid, callId: call.id }, "voice webhook retried for existing call");
    }
    const epoch = await deps.callStore.ensureIdentityEpoch(call.id, call.sessionConfigSnapshot);
    if (call.identityEpoch !== null && epoch !== call.identityEpoch)
      throw new Error("Identity epoch mismatch");
    const disclosure = await recordingDisclosure(deps.db, property.orgId);
    return deps.callStore.runWithIdentityEpoch(
      call.id,
      epoch,
      () =>
        twiml(
          c,
          relayTwiml({
            publicBaseUrl: deps.config.PUBLIC_BASE_URL,
            callId: call.id,
            token: mintRelayToken(deps.config.TWILIO_AUTH_TOKEN, call.id, CallSid),
            welcomeGreeting: withDisclosure(
              welcomeGreeting(property.name, call.recognition),
              disclosure,
            ),
            welcomeGreetingInterruptible: disclosure ? "none" : "any",
            actionPath: VOICE_ACTION_PATH,
          }),
        ),
      call.sessionConfigSnapshot,
    );
  });

  routes.post("/voice/action", async (c) => {
    const parsed = ConnectActionParams.safeParse(c.get("twilioParams"));
    if (!parsed.success) throw badRequest("invalid connect action", parsed.error.issues);
    const p = parsed.data;
    const callLog = log.child({ callSid: p.CallSid });
    const call = await deps.callStore.findBySid(p.CallSid);
    const ctx = call ? await deps.callStore.loadContext(call.id) : null;
    if (!ctx) {
      callLog.warn({ sessionStatus: p.SessionStatus }, "connect action for unknown call");
      return twiml(c, hangupTwiml("Thank you. Goodbye."));
    }
    if (configuredSession(ctx.call.sessionConfigSnapshot, ctx.call.propertyId)) {
      return twiml(c, hangupTwiml("Please contact the office."));
    }
    const handoff = parseHandoffData(p.HandoffData);
    if (p.HandoffData !== undefined && !handoff) {
      callLog.warn({ handoffData: p.HandoffData.slice(0, 200) }, "unparseable handoff data");
    }
    if (handoff && ctx.call.handoffReason !== "emergency") {
      await deps.callStore.recordHandoff(ctx.call.id, handoff.reason, handoff.data);
    }
    callLog.info(
      {
        callId: ctx.call.id,
        sessionStatus: p.SessionStatus,
        sessionDuration: p.SessionDuration,
        handoffReason: handoff?.reason ?? null,
      },
      "relay session ended",
    );
    if (handoff?.reason === "emergency" || ctx.call.handoffReason === "emergency") {
      const disposition = emergencyDisposition(
        ctx.call.handoffReason === "emergency" ? ctx.call.handoffData : (handoff?.data ?? null),
        ctx.property.emergencyContactPhone,
      );
      if (disposition.needsCallback) {
        return twiml(
          c,
          relayTwiml({
            publicBaseUrl: deps.config.PUBLIC_BASE_URL,
            callId: ctx.call.id,
            token: mintRelayToken(deps.config.TWILIO_AUTH_TOKEN, ctx.call.id, p.CallSid),
            welcomeGreeting: disposition.text,
            actionPath: VOICE_ACTION_PATH,
          }),
        );
      }
      if (disposition.transferNumber) {
        return twiml(c, dialTwiml(disposition.text, disposition.transferNumber));
      }
      callLog.warn({ propertyId: ctx.property.id }, "emergency handoff without emergency contact");
      return twiml(c, hangupTwiml(disposition.text));
    }
    if (p.SessionStatus === "failed") {
      callLog.error(
        { errorCode: p.ErrorCode ?? null, errorMessage: p.ErrorMessage ?? null },
        "relay session failed",
      );
      return twiml(c, apologyTwiml());
    }
    return twiml(c, hangupTwiml("Thank you. Goodbye."));
  });

  routes.post("/voice/status", async (c) => {
    const parsed = StatusParams.safeParse(c.get("twilioParams"));
    if (!parsed.success) {
      log.warn({ issues: parsed.error.issues }, "invalid status callback");
      return c.body(null, 204);
    }
    const { CallSid, CallStatus, CallDuration } = parsed.data;
    const callLog = log.child({ callSid: CallSid });
    const status = callStatusFromTwilio(CallStatus);
    if (!status) {
      callLog.debug({ twilioStatus: CallStatus }, "non-terminal status callback");
      return c.body(null, 204);
    }
    let endpoints = 0;
    let triageFrom: TriageStatus | undefined;
    const row = await deps.callStore.close(
      CallSid,
      status,
      durationSeconds(CallDuration),
      async (tx, closed) => {
        endpoints = await enqueueCallCompleted(tx, closed);
      },
      (from) => {
        triageFrom = from;
      },
    );
    if (!row) {
      callLog.info(
        { twilioStatus: CallStatus },
        "status callback for unknown or already closed call",
      );
      return c.body(null, 204);
    }
    if (triageFrom)
      logTriageTransition(log, row.id, triageFrom, "close", "pending", "twilio-status");
    callLog.info(
      { callId: row.id, from: "in_progress", to: row.status, durationSeconds: row.durationSeconds },
      "call closed",
    );
    countCallEnded(deps.metrics, row);
    callLog.debug({ callId: row.id, endpoints }, "call.completed enqueued");
    return c.body(null, 204);
  });

  routes.post("/recording-status", async (c) => {
    const parsed = RecordingStatusParams.safeParse(c.get("twilioParams"));
    if (!parsed.success) {
      log.warn({ issues: parsed.error.issues }, "invalid recording status callback");
      return c.body(null, 204);
    }
    const { CallSid, RecordingSid, RecordingStatus, RecordingUrl } = parsed.data;
    if (RecordingStatus !== "completed") return c.body(null, 204);
    const call = await deps.callStore.findBySid(CallSid);
    if (!call) {
      log.warn({ callSid: CallSid, recordingSid: RecordingSid }, "recording for unknown call");
      return c.body(null, 204);
    }
    await deps.callStore.setRecording(call.id, RecordingSid, RecordingUrl ?? null);
    log.info({ callSid: CallSid, callId: call.id, recordingSid: RecordingSid }, "recording stored");
    return c.body(null, 204);
  });

  return routes;
}
