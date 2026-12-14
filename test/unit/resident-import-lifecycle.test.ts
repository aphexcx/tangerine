import { describe, expect, it } from "vitest";
import {
  allowedEvents,
  events,
  states,
  transition,
  transitions,
} from "../../src/operations/resident-import-lifecycle.js";

describe("resident import lifecycle", () => {
  it("derives every decision and allowed event from the transition table", () => {
    for (const state of states) {
      expect(allowedEvents(state)).toEqual(
        transitions.filter((item) => item.from === state).map((item) => item.event),
      );
      for (const event of events) {
        const entry = transitions.find((item) => item.from === state && item.event === event);
        expect(transition(state, event)).toEqual(
          entry
            ? { ok: true, to: entry.to }
            : {
                ok: false,
                reason: {
                  code: "invalid_transition",
                  message: `Cannot ${event} resident import row in ${state}.`,
                },
              },
        );
      }
    }
  });
});
