import { describe, expect, it } from "vitest";
import { assertTriageTransition } from "../../src/calls/state.js";
import {
  allowedEvents,
  events,
  states,
  transition,
  transitions,
} from "../../src/triage/triage-lifecycle.js";

describe("triage lifecycle", () => {
  it("preserves the legacy graph and represents lease reclaim as a self-transition", () => {
    const expected = [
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
    expect(transitions).toEqual(expected);
    const legacy: Record<string, readonly string[]> = {
      pending: ["running", "skipped"],
      running: ["completed", "failed", "pending", "skipped"],
      failed: ["pending", "running"],
      completed: [],
      skipped: [],
    };
    for (const from of states) {
      for (const to of states) {
        if (legacy[from]?.includes(to))
          expect(() => assertTriageTransition(from, to)).not.toThrow();
        else expect(() => assertTriageTransition(from, to)).toThrow();
      }
    }
  });

  it("derives every decision and allowed event from the table", () => {
    for (const state of states) {
      expect(allowedEvents(state)).toEqual(
        transitions.filter((item) => item.from === state).map((item) => item.event),
      );
      for (const event of events) {
        const match = transitions.find((item) => item.from === state && item.event === event);
        expect(transition(state, event)).toEqual(
          match
            ? { ok: true, to: match.to }
            : {
                ok: false,
                reason: {
                  code: "invalid_transition",
                  message: `Cannot ${event} triage in ${state}.`,
                },
              },
        );
      }
    }
  });
});
