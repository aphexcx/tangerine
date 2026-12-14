import pino from "pino";
import { describe, expect, it } from "vitest";
import {
  ModelRequestLedger,
  type ModelRequestRecord,
  PhysicalCall,
} from "../../src/agent/physical-call.js";
import type { ModelRequestPurpose } from "../../src/db/schema.js";

function harness() {
  const rows: ModelRequestRecord[] = [];
  const ledger = new ModelRequestLedger((row) => rows.push(row));
  const clock = {
    receivedAt: performance.now(),
    log: pino({ level: "silent" }),
    responseId: 3,
    ledger,
  };
  const call = (purpose: ModelRequestPurpose, race?: string) =>
    new PhysicalCall({ model: "m", workflowId: null, purpose, clock, ...(race ? { race } : {}) });
  return { rows, ledger, call, clock };
}

const answer = {
  iteration: 0,
  firstTextAt: null,
  outcome: "ok" as const,
  stopReason: "end_turn",
  retries: 0,
  spokenChars: null,
};

describe("model request ledger", () => {
  it("writes an unraced request once at finish, used, with its own outcome", () => {
    const { rows, call } = harness();
    const router = call("opening_router");
    router.finish("req_1", undefined, "error");
    router.finish("req_1");
    expect(rows).toEqual([
      expect.objectContaining({
        purpose: "opening_router",
        raceId: null,
        used: true,
        outcome: "error",
        responseId: 3,
        providerRequestId: "req_1",
      }),
    ]);
  });

  it("holds an answer until the agent reports what it said, then writes it once", () => {
    const { rows, call, clock } = harness();
    const request = call("answer");
    request.finish("req_2");
    expect(rows).toHaveLength(0);
    request.answered({
      ...answer,
      firstTextAt: clock.receivedAt + 12,
      outcome: "aborted",
      spokenChars: 18,
      stopReason: null,
    });
    request.answered(answer);
    expect(rows).toEqual([
      expect.objectContaining({ outcome: "aborted", spokenChars: 18, iteration: 0 }),
    ]);
    expect(rows[0]?.firstTextMs).toBe(12);
  });

  it("writes a used request once as aborted when the session closes before the answer is reported", () => {
    const { rows, ledger, call } = harness();
    const held = call("speculative", "race-1");
    held.disposition(true, "adopted");
    ledger.close();
    held.answered(answer);
    held.finish("req_3");
    ledger.close();
    expect(rows).toEqual([
      expect.objectContaining({
        purpose: "speculative",
        raceId: "race-1",
        used: true,
        outcome: "aborted",
      }),
    ]);
  });

  it("writes both sides of a race only after each is disposed, marking the one used", () => {
    const { rows, call } = harness();
    const router = call("opening_router", "race-2");
    const held = call("speculative", "race-2");
    router.finish("req_r", undefined, "ok");
    held.finish("req_h");
    expect(rows).toHaveLength(0);
    held.disposition(false, "router_commit");
    router.disposition(true, "router_commit");
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          purpose: "speculative",
          raceId: "race-2",
          used: false,
          outcome: "discarded",
        }),
        expect.objectContaining({
          purpose: "opening_router",
          raceId: "race-2",
          used: true,
          outcome: "ok",
        }),
      ]),
    );
    expect(rows).toHaveLength(2);
  });

  it("keeps an error on a request whose output was not used", () => {
    const { rows, call } = harness();
    const first = call("emergency_check");
    first.joinRace("race-3");
    first.finish(null, undefined, "error");
    first.disposition(false, "clear");
    expect(rows).toEqual([
      expect.objectContaining({ used: false, outcome: "error", raceId: "race-3" }),
    ]);
  });

  it("marks a raced request that nobody adopted as not used when the session closes", () => {
    const { rows, ledger, call } = harness();
    const router = call("opening_router", "race-2");
    router.finish("req_4", undefined, "ok");
    expect(rows).toHaveLength(0);
    ledger.close();
    expect(rows).toEqual([
      expect.objectContaining({ raceId: "race-2", used: false, outcome: "discarded" }),
    ]);
  });
});
