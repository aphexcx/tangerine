import { workOrderStatuses } from "../db/schema.js";

export const states = workOrderStatuses;
export type State = (typeof states)[number];
export const events = [
  "set_open",
  "set_assigned",
  "set_in_progress",
  "set_resolved",
  "set_canceled",
] as const;
export type Event = (typeof events)[number];
export type TransitionLog = { id: string; from: State; event: Event; to: State; actor: string };

export const description =
  "Operator and PMS updates can set any status, including the current status and earlier statuses. Repeated status updates do not produce a work_order.updated webhook.";

export const transitions: readonly { from: State; event: Event; to: State }[] = states.flatMap(
  (from) => states.map((to, index) => ({ from, event: events[index] as Event, to })),
);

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
        reason: { code: "invalid_transition", message: `Cannot ${event} work order in ${state}.` },
      };
}

export function allowedEvents(state: State): Event[] {
  return transitions.filter((item) => item.from === state).map((item) => item.event);
}

export function eventForStatus(status: State): Event {
  return events[states.indexOf(status)] as Event;
}
