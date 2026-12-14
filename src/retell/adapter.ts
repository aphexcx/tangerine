import { upgradeWebSocket } from "@hono/node-server";
import { Hono, type MiddlewareHandler } from "hono";
import type { WebSocket } from "ws";
import { z } from "zod";
import { recordingDisclosure, withDisclosure } from "../calls/disclosure.js";
import { SessionInitializationError } from "../calls/store.js";
import { parseHistoryBoundary } from "../channels/history-boundary.js";
import { asksOpeningRouter } from "../config.js";
import type { Deps } from "../deps.js";
import { configuredSession } from "../lines/config.js";
import { lineBridge } from "../operations/bridge-services.js";
import { bridgeRequest } from "../operations/control-plane-bridge.js";
import { isSuspended, SUSPENDED_VOICE_MESSAGE } from "../service-state.js";
import type { TelephonyAdapter } from "../telephony/types.js";
import { GATEWAY_SIGNATURE_HEADER, verifyGatewaySignature } from "../webhooks/gateway-signature.js";
import { runLoop } from "../workers/loop.js";
import { verifyRetellSignature, verifySocketSecrets } from "./auth.js";
import type { RetellApi } from "./client.js";
import type { CallLeases } from "./lease.js";
import { isTerminal, RetellCalls } from "./service.js";
import { openingGreeting, RetellSession } from "./session.js";

export const RETELL_SOCKET_PATH = "/retell/llm/:secret/:callId";
export const RETELL_WEBHOOK_PATH = "/retell/webhook";

const SUSPENDED_SOCKET_MS = 30_000;

const webhookSchema = z.object({
  event: z.enum(["call_started", "call_ended", "call_analyzed"]),
  call: z.object({ call_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }),
});

export function createRetellAdapter(
  deps: Deps,
  options: {
    api: RetellApi;
    leases: CallLeases;
    responseTimeoutMs?: number;
    firstHoldPhraseMs?: number;
    secondHoldPhraseMs?: number;
    idleTimeoutMs?: number;
  },
): TelephonyAdapter {
  const log = deps.log.child({ module: "retell" });
  const calls = new RetellCalls(deps, options.api);
  const resolve = async (callId: string) => {
    const resolved = await calls.resolve(callId);
    try {
      await deps.callStore.assertSessionReady(resolved.call);
    } catch (err) {
      log.error(
        {
          callId: resolved.call.id,
          provider: "retell",
          reason:
            err instanceof Error && err.message === "Session initialization incomplete"
              ? "initialization_incomplete"
              : "invalid_or_unavailable",
        },
        "session configuration unavailable",
      );
      throw err;
    }
    return resolved;
  };
  const sessions = new Map<string, { session: RetellSession; done: Promise<void> }>();
  const closing = new Set<Promise<void>>();
  const admitted = new Set<Promise<void>>();
  let stopping = false;

  const socketHandler: MiddlewareHandler = async (c, next) => {
    if (
      !verifySocketSecrets(
        deps.config.RETELL_WEBSOCKET_SECRET,
        deps.config.RETELL_WEBSOCKET_PREVIOUS_SECRET,
        c.req.param("secret") ?? "",
      )
    )
      return c.text("Unauthorized", 401);
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket")
      return c.text("WebSocket required", 400);
    const callId = c.req.param("callId") ?? "";
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(callId)) return c.text("Invalid call", 400);
    if (stopping || admitted.size >= 4) return c.text("Voice capacity unavailable", 503);
    let releaseAdmission: () => void = () => undefined;
    const admission = new Promise<void>((resolve) => {
      releaseAdmission = resolve;
    });
    admitted.add(admission);
    const finishAdmission = () => {
      admitted.delete(admission);
      releaseAdmission();
    };
    if (isSuspended(deps.config)) {
      let resume = false;
      let suspendedGreeting = SUSPENDED_VOICE_MESSAGE;
      let suspendedCallId = "";
      let suspendedEpoch = "";
      try {
        const { call } = await resolve(callId);
        suspendedCallId = call.id;
        suspendedEpoch = await deps.callStore.ensureIdentityEpoch(
          call.id,
          call.sessionConfigSnapshot,
        );
        const prior = await deps.callStore.listTurns(call.id);
        resume = prior.some((turn) => turn.role === "caller" || turn.role === "agent");
        if (!resume) {
          suspendedGreeting = withDisclosure(
            SUSPENDED_VOICE_MESSAGE,
            await recordingDisclosure(deps.db, call.orgId),
          );
          log.info(
            { callId: call.id },
            "suspended inbound call answered with the unavailable message",
          );
        }
      } catch (err) {
        finishAdmission();
        log.warn(
          err instanceof SessionInitializationError
            ? "Retell session initialization incomplete"
            : "Retell socket authorization or lookup failed",
        );
        return c.text("Call unavailable", 503);
      }
      if (!resume) {
        const suspendedHandshake = setTimeout(finishAdmission, 7000);
        suspendedHandshake.unref();
        const upgrade = upgradeWebSocket(
          () => {
            let fallback: ReturnType<typeof setTimeout> | undefined;
            const clear = () => {
              if (fallback) clearTimeout(fallback);
            };
            return {
              onOpen(_evt, ws) {
                clearTimeout(suspendedHandshake);
                void deps.callStore
                  .runWithIdentityEpoch(suspendedCallId, suspendedEpoch, () => {
                    ws.send(
                      JSON.stringify({
                        response_type: "response",
                        response_id: 0,
                        content: suspendedGreeting,
                        content_complete: true,
                        end_call: true,
                        no_interruption_allowed: true,
                      }),
                    );
                  })
                  .catch(() => ws.close());
                fallback = setTimeout(
                  () => ws.close(),
                  Math.min(2_147_483_647, SUSPENDED_SOCKET_MS + suspendedGreeting.length * 1000),
                );
                fallback.unref();
              },
              onClose() {
                clear();
                finishAdmission();
              },
              onError() {
                clear();
                finishAdmission();
              },
            };
          },
          { onError: () => log.warn({ callId }, "Retell socket failed") },
        );
        const result = await upgrade(c, next);
        if (result?.status !== 200) {
          clearTimeout(suspendedHandshake);
          finishAdmission();
        }
        return result;
      }
    }
    let handedOff = false;
    let release: (() => Promise<void>) | undefined;
    try {
      const { call, remote, binding } = await resolve(callId);
      const lease = await options.leases.acquire(call.id);
      if (!lease) return c.text("Call already connected", 409);
      release = lease.release;
      if (stopping || call.status !== "in_progress" || isTerminal(remote)) {
        await lease.release();
        return c.text("Call not active", 409);
      }
      const identityEpoch = await deps.callStore.ensureIdentityEpoch(
        call.id,
        call.sessionConfigSnapshot,
      );
      const prior = await deps.callStore.listTurns(call.id);
      const disclosure = await recordingDisclosure(deps.db, call.orgId);
      const greeted = prior.some((turn) => turn.role === "agent" || turn.role === "caller");
      const disclosed =
        !disclosure ||
        prior.some((turn) => turn.role === "agent" && turn.content.includes(disclosure));
      const opening = await openingGreeting(deps.db, call);
      const greeting =
        parseHistoryBoundary(call.historyBoundary).kind === "discard"
          ? null
          : !greeted
            ? withDisclosure(opening, disclosure)
            : disclosed
              ? null
              : disclosure;
      let session: RetellSession | null = null;
      let finish: () => void = () => undefined;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let closeWork: Promise<void> | undefined;
      const close = (): Promise<void> => {
        if (closeWork) return closeWork;
        closeWork = (async () => {
          try {
            await session?.drain();
          } catch {
            log.error({ callId: call.id }, "Retell drain failed");
          } finally {
            try {
              await lease.release();
            } catch {
              log.warn("Retell call lease release failed");
            } finally {
              sessions.delete(callId);
              finish();
              finishAdmission();
            }
          }
        })();
        closing.add(closeWork);
        void closeWork.finally(() => closing.delete(closeWork as Promise<void>));
        return closeWork;
      };
      const handshakeTimeout = setTimeout(() => {
        if (!session) void close();
      }, 7000);
      handshakeTimeout.unref();
      const upgrade = upgradeWebSocket(
        () => ({
          onOpen(_evt, ws) {
            clearTimeout(handshakeTimeout);
            if (stopping || closeWork) {
              ws.close();
              void close();
              return;
            }
            session = new RetellSession({
              callId: call.id,
              configured: configuredSession(call.sessionConfigSnapshot, call.propertyId),
              fence: lease.fence,
              identityEpoch,
              providerCallId: callId,
              socket: {
                send: (message) => ws.send(JSON.stringify(message)),
                close: () => (ws.raw as WebSocket).terminate(),
                closeGracefully: () => (ws.raw as WebSocket).close(),
              },
              store: deps.callStore,
              factory: deps.voiceAgentFactory,
              openingRouter: asksOpeningRouter(deps.config),
              ...(deps.config.RETELL_ANSWER_HEDGE ? { answerHedge: true } : {}),
              ...(deps.config.RETELL_ANSWER_HEDGE_LINES
                ? { answerHedgeLines: deps.config.RETELL_ANSWER_HEDGE_LINES }
                : {}),
              ...(deps.config.RETELL_INTERRUPTION_SENSITIVITY === null
                ? {}
                : { interruptionSensitivity: deps.config.RETELL_INTERRUPTION_SENSITIVITY }),
              log,
              openingGreeting: opening,
              routingSafetyCounter: deps.metrics.routingSafety,
              destinationAllowed: async (number, orgId) => {
                if (deps.config.RETELL_BINDINGS.some((item) => item.phoneNumber === number))
                  return false;
                const result = await bridgeRequest(
                  deps.config,
                  {
                    surface: "http",
                    orgId,
                    keyId: "routing-runtime",
                    scopes: [],
                    propertyIds: null,
                  },
                  {
                    bridge: lineBridge,
                    method: "POST",
                    suffix: "/routing-check",
                    body: { number },
                    requestId: crypto.randomUUID(),
                  },
                );
                return (
                  typeof result === "object" &&
                  result !== null &&
                  "allowed" in result &&
                  result.allowed === true
                );
              },
              ...(binding.emergencyTransferNumber
                ? { emergencyTransferNumber: binding.emergencyTransferNumber }
                : {}),
              ...(options.responseTimeoutMs !== undefined
                ? { responseTimeoutMs: options.responseTimeoutMs }
                : {}),
              ...(options.firstHoldPhraseMs !== undefined
                ? { firstHoldPhraseMs: options.firstHoldPhraseMs }
                : {}),
              ...(options.secondHoldPhraseMs !== undefined
                ? { secondHoldPhraseMs: options.secondHoldPhraseMs }
                : {}),
              ...(options.idleTimeoutMs !== undefined
                ? { idleTimeoutMs: options.idleTimeoutMs }
                : {}),
            });
            sessions.set(callId, { session, done });
            lease.onLost(() => session?.stop({ reason: "lease_lost" }));
            session.start(greeting);
          },
          onMessage(event) {
            if (typeof event.data !== "string") {
              session?.stop({ reason: "invalid_frame" });
              return;
            }
            session?.receive(event.data);
          },
          onClose() {
            void close();
          },
          onError() {
            session?.stop({ reason: "socket_error" });
            void close();
          },
        }),
        {
          onError: () => {
            log.warn({ callId: call.id }, "Retell socket failed");
            void close();
          },
        },
      );
      const result = await upgrade(c, next);
      handedOff = result?.status === 200;
      if (!handedOff) await close();
      return result;
    } catch (err) {
      await release?.().catch(() => undefined);
      log.warn(
        err instanceof SessionInitializationError
          ? "Retell session initialization incomplete"
          : "Retell socket authorization or lookup failed",
      );
      return c.text("Call unavailable", 503);
    } finally {
      if (!handedOff) finishAdmission();
    }
  };

  const finalize = async (callId: string): Promise<boolean> => {
    const resolved = await calls.resolve(callId, { allowUnboundTerminal: true });
    if (!isTerminal(resolved.remote)) return false;
    const active = sessions.get(callId);
    if (active) {
      active.session.stop({ reason: "finalized" });
      await active.done;
    }
    const lease = await options.leases.acquire(resolved.call.id);
    if (!lease) return false;
    try {
      return await calls.finalize(resolved, lease.fence);
    } finally {
      await lease.release();
    }
  };

  const webhook = new Hono();
  webhook.post("/", async (c) => {
    const raw = new Uint8Array(await c.req.arrayBuffer());
    const trusted =
      deps.config.WEBHOOK_TRUST_MODE === "gateway"
        ? verifyGatewaySignature(
            raw,
            deps.config.RETELL_GATEWAY_WEBHOOK_SECRET,
            c.req.header(GATEWAY_SIGNATURE_HEADER),
          )
        : verifyRetellSignature(
            raw,
            deps.config.RETELL_API_KEY,
            c.req.header("x-retell-signature"),
          );
    if (!trusted) return c.text("Unauthorized", 401);
    let parsed: ReturnType<typeof webhookSchema.safeParse>;
    try {
      parsed = webhookSchema.safeParse(JSON.parse(Buffer.from(raw).toString("utf8")));
    } catch {
      return c.text("Invalid JSON", 400);
    }
    if (!parsed.success) return c.text("Unsupported event", 400);
    if (stopping) return c.text("Unavailable", 503);
    try {
      const { event, call } = parsed.data;
      if (event === "call_started") await resolve(call.call_id);
      else if (!(await finalize(call.call_id))) return c.text("Final call data not ready", 503);
      return c.body(null, 204);
    } catch (err) {
      log.warn({ err }, "Retell webhook binding or finalization failed; retry required");
      return c.text("Call unavailable", 503);
    }
  });

  return {
    provider: "retell",
    capabilities: { transfer: "retell-cold-transfer", recording: "provider-managed" },
    mount(app) {
      app.get(RETELL_SOCKET_PATH, socketHandler);
      app.route(RETELL_WEBHOOK_PATH, webhook);
    },
    run(signal) {
      return runLoop({
        name: "retell-reconciliation",
        log,
        signal,
        pollMs: deps.config.RETELL_RECONCILE_POLL_MS,
        tick: async () => {
          for (const callId of await calls.pendingCallIds()) {
            if (signal.aborted) break;
            if (sessions.has(callId)) continue;
            try {
              await finalize(callId);
            } catch {
              log.warn({ providerCallId: callId }, "Retell call reconciliation deferred");
            } finally {
              await calls.deferReconciliation(callId);
            }
          }
          return "idle";
        },
      });
    },
    liveSessions: () => admitted.size,
    async drain() {
      stopping = true;
      const pending = [...sessions.values()];
      for (const { session } of pending) session.stop({ reason: "shutdown" });
      await Promise.all([...admitted, ...pending.map((s) => s.done), ...closing]);
    },
  };
}
