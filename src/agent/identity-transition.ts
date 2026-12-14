import type { Logger } from "../logger.js";
import { type Event, identityState, transition } from "./identity-lifecycle.js";
import type { CallContext } from "./types.js";

export function applyIdentityTransition(ctx: CallContext, event: Event, log: Logger): void {
  const from = identityState(ctx.callerVerified, ctx.identityInvalidated);
  const result = transition(from, event);
  if (!result.ok) throw new Error(result.reason.message);
  ctx.callerVerified = result.to === "verified" || result.to === "verified_pending";
  if (event !== "lookup_succeeded") {
    ctx.identityInvalidated =
      result.to === "invalidation_pending" || result.to === "verified_pending";
  }
  log.info(
    { machine: "identity", id: ctx.callId, from, event, to: result.to, actor: "agent" },
    "identity transition",
  );
}
