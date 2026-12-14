export const states = [
  "unverified",
  "verified",
  "invalidation_pending",
  "verified_pending",
] as const;
export type State = (typeof states)[number];
export const events = ["lookup_succeeded", "invalidation_started", "invalidation_cleared"] as const;
export type Event = (typeof events)[number];

export const description =
  "The in-memory identity barrier tracks verification and pending history sanitization independently. A successful lookup can occur while sanitization is pending; it does not cancel that pending sanitization. Durable identity links and trusted tool evidence are restored separately and are not lifecycle state.";

export const transitions: readonly { from: State; event: Event; to: State }[] = [
  { from: "unverified", event: "lookup_succeeded", to: "verified" },
  { from: "verified", event: "lookup_succeeded", to: "verified" },
  { from: "invalidation_pending", event: "lookup_succeeded", to: "verified_pending" },
  { from: "verified_pending", event: "lookup_succeeded", to: "verified_pending" },
  { from: "unverified", event: "invalidation_started", to: "invalidation_pending" },
  { from: "verified", event: "invalidation_started", to: "invalidation_pending" },
  { from: "invalidation_pending", event: "invalidation_started", to: "invalidation_pending" },
  { from: "verified_pending", event: "invalidation_started", to: "invalidation_pending" },
  { from: "unverified", event: "invalidation_cleared", to: "unverified" },
  { from: "verified", event: "invalidation_cleared", to: "verified" },
  { from: "invalidation_pending", event: "invalidation_cleared", to: "unverified" },
  { from: "verified_pending", event: "invalidation_cleared", to: "verified" },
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
        reason: { code: "invalid_transition", message: `Cannot ${event} identity in ${state}.` },
      };
}

export function allowedEvents(state: State): Event[] {
  return transitions.filter((item) => item.from === state).map((item) => item.event);
}

export function identityState(verified: boolean, invalidated: boolean | undefined): State {
  if (invalidated) return verified ? "verified_pending" : "invalidation_pending";
  return verified ? "verified" : "unverified";
}
