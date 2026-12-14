import { randomUUID } from "node:crypto";
import { upgradeWebSocket } from "@hono/node-server";
import type { MiddlewareHandler } from "hono";
import type { Deps } from "../../deps.js";
import { isSuspended } from "../../service-state.js";
import { startRecording } from "../recording.js";
import { RELAY_PATH } from "../twiml.js";
import { RelaySession, type RelaySessionDeps } from "./session.js";

export { RELAY_PATH };

export type RelayRoute = {
  handler: MiddlewareHandler;
  drain(): Promise<void>;
  liveSessions(): number;
};

export function createRelayRoute(deps: Deps): RelayRoute {
  const log = deps.log.child({ module: "relay" });
  const open = new Set<Promise<void>>();
  const upgrade = upgradeWebSocket(
    () => {
      const connLog = log.child({ connId: randomUUID() });
      let session: RelaySession | null = null;
      let closed: () => void = () => undefined;
      const closedPromise = new Promise<void>((resolve) => {
        closed = resolve;
      });
      return {
        onOpen(_evt, ws) {
          const sessionDeps: RelaySessionDeps = {
            socket: {
              send: (msg) => ws.send(JSON.stringify(msg)),
              close: () => ws.close(),
            },
            agentFactory: deps.voiceAgentFactory,
            callStore: deps.callStore,
            log: connLog,
            metrics: deps.metrics,
            model: deps.config.VOICE_MODEL,
            relayTokenSecret: deps.config.TWILIO_AUTH_TOKEN,
            ...(deps.config.RECORD_CALLS
              ? { onSetup: (callSid: string) => startRecording(deps, callSid) }
              : {}),
          };
          session = new RelaySession(sessionDeps);
          open.add(closedPromise);
          connLog.info("relay socket opened");
        },
        onMessage(evt) {
          if (typeof evt.data !== "string") {
            connLog.warn({ kind: typeof evt.data }, "non-text relay frame ignored");
            return;
          }
          if (!session) {
            connLog.warn("relay frame before open ignored");
            return;
          }
          session.handleMessage(evt.data).catch((err: unknown) => {
            connLog.error({ err }, "relay frame handler failed");
          });
        },
        onClose() {
          if (!session) return;
          session
            .handleClose()
            .catch((err: unknown) => {
              connLog.error({ err }, "relay close handler failed");
            })
            .finally(() => {
              open.delete(closedPromise);
              closed();
            });
        },
        onError(evt) {
          connLog.error({ err: "error" in evt ? evt.error : evt }, "relay socket error");
        },
      };
    },
    {
      onError: (err) => log.error({ err }, "relay websocket handler threw"),
    },
  );

  const handler: MiddlewareHandler = async (c, next) => {
    // A suspended cell refuses new relay sockets. The call id arrives in the first frame, after
    // the upgrade, so this cannot distinguish a reconnect of a call already in progress.
    if (isSuspended(deps.config)) return c.text("Service suspended", 503);
    return upgrade(c, next);
  };

  return {
    handler,
    drain: () => Promise.all(open).then(() => undefined),
    liveSessions: () => open.size,
  };
}
