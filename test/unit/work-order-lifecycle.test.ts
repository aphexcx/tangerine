import { describe, expect, it } from "vitest";
import {
  allowedEvents,
  type Event,
  eventForStatus,
  events,
  states,
  transition,
} from "../../src/work-orders/work-order-lifecycle.js";

describe("work order lifecycle", () => {
  it("allows every status from every state", () => {
    for (const from of states) {
      expect(allowedEvents(from)).toEqual(events);
      for (const to of states) {
        expect(transition(from, eventForStatus(to))).toEqual({ ok: true, to });
      }
    }
  });

  it("returns a stable reason for unknown events", () => {
    expect(transition("open", "unknown" as Event)).toEqual({
      ok: false,
      reason: { code: "invalid_transition", message: "Cannot unknown work order in open." },
    });
  });
});
