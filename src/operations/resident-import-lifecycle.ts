export const states = ["absent", "failed", "matched", "created", "redacted", "other"] as const;
export type State = (typeof states)[number];
export const events = ["recordFailed", "recordMatched", "recordCreated", "redact"] as const;
export type Event = (typeof events)[number];
export type TransitionRecord = { id: string; from: State; event: Event; to: State };

export function rowState(status: string, requestHash: string): State {
  if (requestHash === "redacted") return "redacted";
  return status === "failed" || status === "matched" || status === "created" ? status : "other";
}

export const description =
  "A row is identified by its organization, import and row key. A successful outcome is replayed without a write; a failed row may be retried only with the same request hash. Resident deletion deliberately redacts every unredacted failed import row in the organization, as well as rows linked to that resident. Redaction preserves the stored outcome and prevents further imports into the affected import.";

export const transitions: readonly { from: State; event: Event; to: State }[] = [
  { from: "absent", event: "recordFailed", to: "failed" },
  { from: "absent", event: "recordMatched", to: "matched" },
  { from: "absent", event: "recordCreated", to: "created" },
  { from: "failed", event: "recordFailed", to: "failed" },
  { from: "failed", event: "recordMatched", to: "matched" },
  { from: "failed", event: "recordCreated", to: "created" },
  { from: "failed", event: "redact", to: "redacted" },
  { from: "matched", event: "redact", to: "redacted" },
  { from: "created", event: "redact", to: "redacted" },
  { from: "redacted", event: "redact", to: "redacted" },
  { from: "other", event: "redact", to: "redacted" },
];

export function transition(
  state: State,
  event: Event,
):
  | { ok: true; to: State }
  | { ok: false; reason: { code: "invalid_transition"; message: string } } {
  const match = transitions.find((item) => item.from === state && item.event === event);
  return match
    ? { ok: true, to: match.to }
    : {
        ok: false,
        reason: {
          code: "invalid_transition",
          message: `Cannot ${event} resident import row in ${state}.`,
        },
      };
}

export function allowedEvents(state: State): Event[] {
  return transitions.filter((item) => item.from === state).map((item) => item.event);
}
