export const states = ["unreviewed", "reviewed"] as const;
export type State = (typeof states)[number];
export const events = ["markReviewed", "markUnreviewed"] as const;
export type Event = (typeof events)[number];

export const description =
  "Repeating the current state is a successful no-op. The marker is independent of transcript and triage changes.";

export const transitions: readonly { from: State; event: Event; to: State }[] = [
  { from: "unreviewed", event: "markReviewed", to: "reviewed" },
  { from: "unreviewed", event: "markUnreviewed", to: "unreviewed" },
  { from: "reviewed", event: "markReviewed", to: "reviewed" },
  { from: "reviewed", event: "markUnreviewed", to: "unreviewed" },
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
        reason: { code: "invalid_transition", message: `Cannot ${event} call review in ${state}.` },
      };
}

export function allowedEvents(state: State): Event[] {
  return transitions.filter((item) => item.from === state).map((item) => item.event);
}
