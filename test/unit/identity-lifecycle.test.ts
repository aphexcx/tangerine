import { describe, expect, it, vi } from "vitest";
import {
  allowedEvents,
  events,
  identityState,
  states,
  transition,
  transitions,
} from "../../src/agent/identity-lifecycle.js";
import { applyIdentityTransition } from "../../src/agent/identity-transition.js";
import type { CallContext } from "../../src/agent/types.js";
import type { Logger } from "../../src/logger.js";

describe("identity lifecycle", () => {
  it("derives allowed events and transitions from the table", () => {
    const expected = {
      unverified: ["verified", "invalidation_pending", "unverified"],
      verified: ["verified", "invalidation_pending", "verified"],
      invalidation_pending: ["verified_pending", "invalidation_pending", "unverified"],
      verified_pending: ["verified_pending", "invalidation_pending", "verified"],
    };
    for (const state of states) {
      expect(allowedEvents(state)).toEqual(events);
      for (const [index, event] of events.entries()) {
        const rows = transitions.filter((row) => row.from === state && row.event === event);
        expect(rows).toHaveLength(1);
        expect(transition(state, event)).toEqual({ ok: true, to: expected[state][index] });
      }
    }
  });

  it("keeps pending invalidation after a successful lookup until sanitization", () => {
    expect(identityState(false, undefined)).toBe("unverified");
    expect(identityState(true, false)).toBe("verified");
    expect(transition("invalidation_pending", "lookup_succeeded")).toEqual({
      ok: true,
      to: "verified_pending",
    });
    expect(transition("invalidation_pending", "invalidation_cleared")).toEqual({
      ok: true,
      to: "unverified",
    });
  });

  it("returns a stable refusal for an unknown transition", () => {
    expect(transition("unverified", "unknown" as (typeof events)[number])).toEqual({
      ok: false,
      reason: {
        code: "invalid_transition",
        message: "Cannot unknown identity in unverified.",
      },
    });
  });

  it("logs only the call identifier and transition metadata", () => {
    const info = vi.fn();
    const ctx = {
      callId: "call-1",
      callerVerified: false,
      resident: { name: "private name" },
      unit: { label: "private unit" },
      openWorkOrders: [{ title: "private order" }],
    } as unknown as CallContext;
    applyIdentityTransition(ctx, "lookup_succeeded", { info } as unknown as Logger);
    expect(info).toHaveBeenCalledWith(
      {
        machine: "identity",
        id: "call-1",
        from: "unverified",
        event: "lookup_succeeded",
        to: "verified",
        actor: "agent",
      },
      "identity transition",
    );
    expect(ctx.identityInvalidated).toBeUndefined();
  });
});
