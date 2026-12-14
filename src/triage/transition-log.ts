import type { TriageStatus } from "../db/schema.js";
import type { Logger } from "../logger.js";
import type { Event } from "./triage-lifecycle.js";

export function logTriageTransition(
  log: Logger,
  id: string,
  from: TriageStatus,
  event: Event,
  to: TriageStatus,
  actor: string,
): void {
  log.info({ machine: "triage", id, from, event, to, actor }, "lifecycle transition");
}
