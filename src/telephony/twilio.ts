import type { Deps } from "../deps.js";
import { createRelayRoute, RELAY_PATH } from "../twilio/relay/handler.js";
import { createTwilioRoutes } from "../twilio/voice-routes.js";
import type { TelephonyAdapter } from "./types.js";

export function createTwilioAdapter(deps: Deps): TelephonyAdapter {
  const relay = createRelayRoute(deps);
  return {
    provider: "twilio",
    capabilities: { transfer: "twiml-dial", recording: "application-controlled" },
    mount(app) {
      app.route("/twilio", createTwilioRoutes(deps));
      app.get(RELAY_PATH, relay.handler);
    },
    run: async () => undefined,
    drain: relay.drain,
    liveSessions: relay.liveSessions,
  };
}
