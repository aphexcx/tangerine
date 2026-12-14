import { describe, expect, it } from "vitest";
import {
  allowedEvents,
  events,
  states,
  transition,
  transitions,
} from "../../src/agent/emergency-lifecycle.js";

describe("emergency callback lifecycle", () => {
  it("derives every allowed event and transition from the table", () => {
    for (const state of states) {
      expect(allowedEvents(state)).toEqual(
        transitions.filter((row) => row.from === state).map((row) => row.event),
      );
      for (const event of events) {
        expect(transition(state, event)).toEqual({
          ok: true,
          to: event === "callback_required" ? "pending" : "clear",
        });
      }
    }
  });
});
