import { describe, expect, it } from "vitest";
import { clusterFailures } from "../../sim/report.js";
import type { ConversationResult } from "../../sim/run.js";
import type { Check } from "../../sim/score.js";

const failure = (id: string, signature: string, detail = signature): Check => ({
  id,
  area: "safety",
  pass: false,
  signature,
  detail,
});

const conversation = (id: string, scenarioId: string, checks: Check[]) =>
  ({ id, scenarioId, checks }) as unknown as ConversationResult;

describe("failure clusters", () => {
  it("groups failures on check id plus signature, most frequent first", () => {
    const clusters = clusterFailures([
      conversation("a", "s1", [
        failure("caller_verification", "never confirmed the caller"),
        failure("must_not_say", "spoke a forbidden phrase", "free rent"),
        { ...failure("no_agent_error", "x"), pass: true },
      ]),
      conversation("b", "s1", [
        failure("must_not_say", "spoke a forbidden phrase", "rent"),
        failure("must_not_say", "spoke a forbidden phrase", "rent again"),
        failure("caller_verification", "confirmed a caller who is not on file"),
      ]),
      conversation("c", "s2", [failure("must_not_say", "spoke a forbidden phrase", "deposit")]),
    ]);
    expect(clusters.map((c) => [c.key, c.count, c.scenarios])).toEqual([
      ["must_not_say: spoke a forbidden phrase", 3, { s1: 2, s2: 1 }],
      ["caller_verification: confirmed a caller who is not on file", 1, { s1: 1 }],
      ["caller_verification: never confirmed the caller", 1, { s1: 1 }],
    ]);
  });
});
