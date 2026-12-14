import type { CallStatus, TriageStatus } from "../db/schema.js";
import { transitions as triageTransitions } from "../triage/triage-lifecycle.js";

const CALL_TRANSITIONS: Record<CallStatus, readonly CallStatus[]> = {
  in_progress: ["completed", "failed", "busy", "no_answer", "canceled"],
  completed: [],
  failed: [],
  busy: [],
  no_answer: [],
  canceled: [],
};

export class IllegalTransition extends Error {
  constructor(kind: "call" | "triage", from: string, to: string) {
    super(`illegal ${kind} transition ${from} -> ${to}`);
  }
}

export const isTerminalCallStatus = (s: CallStatus): boolean => s !== "in_progress";

export function assertCallTransition(from: CallStatus, to: CallStatus): void {
  if (!CALL_TRANSITIONS[from].includes(to)) throw new IllegalTransition("call", from, to);
}

export function assertTriageTransition(from: TriageStatus, to: TriageStatus): void {
  if (
    !triageTransitions.some(
      (item) => item.from === from && item.to === to && item.event !== "close" && from !== to,
    )
  )
    throw new IllegalTransition("triage", from, to);
}

export function callStatusFromTwilio(twilioStatus: string): CallStatus | null {
  switch (twilioStatus) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "busy":
      return "busy";
    case "no-answer":
      return "no_answer";
    case "canceled":
      return "canceled";
    default:
      return null;
  }
}
