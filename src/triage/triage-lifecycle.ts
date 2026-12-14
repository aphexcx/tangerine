export const states = ["pending", "running", "completed", "failed", "skipped"] as const;
export type State = (typeof states)[number];
export const events = ["claim", "reclaim", "complete", "fail", "skip", "rearm", "close"] as const;
export type Event = (typeof events)[number];

export const description =
  "`triageNextAttemptAt` means due time for pending, lease expiry for running, and retry time for failed. Null means immediately due for pending and abandoned for failed. A delayed worker can load a successor's attempt after reclaim.\n\nThe pending skip and rearm edges retain the legacy transition assertions; the triage worker does not write those edges. Rearming an abandoned failure currently changes its retry time, not its status. Closing a voice call resets triage to pending from any existing state, including pending itself, while retaining attempts, error and summary.";

export const transitions: readonly { from: State; event: Event; to: State }[] = [
  { from: "pending", event: "claim", to: "running" },
  { from: "failed", event: "claim", to: "running" },
  { from: "running", event: "reclaim", to: "running" },
  { from: "running", event: "complete", to: "completed" },
  { from: "running", event: "fail", to: "failed" },
  { from: "running", event: "skip", to: "skipped" },
  { from: "pending", event: "skip", to: "skipped" },
  { from: "running", event: "rearm", to: "pending" },
  { from: "failed", event: "rearm", to: "pending" },
  { from: "pending", event: "close", to: "pending" },
  { from: "running", event: "close", to: "pending" },
  { from: "completed", event: "close", to: "pending" },
  { from: "failed", event: "close", to: "pending" },
  { from: "skipped", event: "close", to: "pending" },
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
        reason: { code: "invalid_transition", message: `Cannot ${event} triage in ${state}.` },
      };
}

export function allowedEvents(state: State): Event[] {
  return transitions.filter((item) => item.from === state).map((item) => item.event);
}
