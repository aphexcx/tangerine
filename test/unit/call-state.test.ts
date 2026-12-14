import { describe, expect, it } from "vitest";
import {
  assertCallTransition,
  assertTriageTransition,
  callStatusFromTwilio,
  IllegalTransition,
  isTerminalCallStatus,
} from "../../src/calls/state.js";

describe("call state machine", () => {
  it("allows in_progress to any terminal status", () => {
    for (const to of ["completed", "failed", "busy", "no_answer", "canceled"] as const) {
      expect(() => assertCallTransition("in_progress", to)).not.toThrow();
      expect(isTerminalCallStatus(to)).toBe(true);
    }
  });

  it("rejects leaving a terminal status", () => {
    expect(() => assertCallTransition("completed", "failed")).toThrow(IllegalTransition);
    expect(() => assertCallTransition("completed", "in_progress")).toThrow(IllegalTransition);
  });

  it("maps Twilio statuses", () => {
    expect(callStatusFromTwilio("completed")).toBe("completed");
    expect(callStatusFromTwilio("no-answer")).toBe("no_answer");
    expect(callStatusFromTwilio("failed")).toBe("failed");
    expect(callStatusFromTwilio("busy")).toBe("busy");
    expect(callStatusFromTwilio("canceled")).toBe("canceled");
    expect(callStatusFromTwilio("queued")).toBeNull();
    expect(callStatusFromTwilio("initiated")).toBeNull();
    expect(callStatusFromTwilio("ringing")).toBeNull();
    expect(callStatusFromTwilio("in-progress")).toBeNull();
  });
});

describe("triage state machine", () => {
  it("allows retry after failure", () => {
    expect(() => assertTriageTransition("pending", "running")).not.toThrow();
    expect(() => assertTriageTransition("running", "failed")).not.toThrow();
    expect(() => assertTriageTransition("failed", "running")).not.toThrow();
  });
  it("allows skipping a claimed call without caller speech", () => {
    expect(() => assertTriageTransition("running", "skipped")).not.toThrow();
  });
  it("rejects re-running a completed triage", () => {
    expect(() => assertTriageTransition("completed", "running")).toThrow(IllegalTransition);
    expect(() => assertTriageTransition("skipped", "running")).toThrow(IllegalTransition);
  });
});
