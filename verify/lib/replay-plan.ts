import { SCENARIOS } from "../scenarios/index.js";
import { needsFakesTls } from "./fakes-tls.js";

export function selectScenarios(names: string[]) {
  if (!names.length) return [...SCENARIOS];
  return names.map((name) => {
    const found = SCENARIOS.find((scenario) => scenario.name === name);
    if (!found) throw new Error(`unknown scenario ${name}; see pnpm verify list`);
    return found;
  });
}

export function replayPlan(names: string[]) {
  return {
    scenarios: selectScenarios(names),
    topology: {
      fakesTls: SCENARIOS.some(needsFakesTls),
      rentvine: SCENARIOS.some((scenario) => scenario.rentvine !== undefined),
      webhookNetwork: SCENARIOS.some((scenario) => scenario.receivesWebhooks === true),
      managedNetwork: SCENARIOS.some((scenario) => scenario.managedListener === true),
    },
  };
}
