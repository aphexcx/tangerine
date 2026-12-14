import { describe, expect, it } from "vitest";
import {
  allowedEvents,
  events,
  states,
  transition,
  transitions,
} from "../../src/calls/call-review-lifecycle.js";

describe("call review lifecycle", () => {
  it("supports both events from both states including no-ops", () => {
    for (const state of states) {
      expect(allowedEvents(state)).toEqual(events);
      for (const event of events) {
        expect(transition(state, event)).toEqual({
          ok: true,
          to: event === "markReviewed" ? "reviewed" : "unreviewed",
        });
      }
    }
    expect(transitions).toHaveLength(4);
  });

  it("returns a structured refusal for an unknown event", () => {
    expect(transition("reviewed", "unknown" as (typeof events)[number])).toEqual({
      ok: false,
      reason: { code: "invalid_transition", message: "Cannot unknown call review in reviewed." },
    });
  });
});
