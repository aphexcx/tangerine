import type { Deps } from "../deps.js";
import { runLoop } from "../workers/loop.js";
import { closeIdleTextConversations } from "./store.js";
import { PROFILES } from "./types.js";

export function startTextCloser(
  deps: Pick<Deps, "db" | "log">,
  options: { pollMs: number; signal: AbortSignal },
): Promise<void> {
  const log = deps.log.child({ module: "text-closer" });
  return runLoop({
    name: "text-closer",
    log,
    pollMs: options.pollMs,
    signal: options.signal,
    tick: async () => {
      const closed = await closeIdleTextConversations(deps.db, {
        smsMs: PROFILES.sms.session.idleTimeoutMs,
        webChatMs: PROFILES.web_chat.session.idleTimeoutMs,
      });
      if (closed > 0) log.info({ closed }, "closed idle text conversations");
      return closed > 0 ? "worked" : "idle";
    },
  });
}
