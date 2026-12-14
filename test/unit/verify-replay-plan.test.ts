import { expect, it } from "vitest";
import { replayPlan } from "../../verify/lib/replay-plan.js";

it("selects scenarios without changing the full replay topology", () => {
  const full = replayPlan([]);
  expect(full.topology).toEqual({
    fakesTls: true,
    rentvine: true,
    webhookNetwork: true,
    managedNetwork: true,
  });
  for (const scenario of full.scenarios) {
    expect(replayPlan([scenario.name])).toEqual({ scenarios: [scenario], topology: full.topology });
  }
  expect(() => replayPlan(["unregistered-scenario"])).toThrow("unknown scenario");
});
