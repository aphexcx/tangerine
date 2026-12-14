import { UPGRADE_BASELINE } from "./lib/upgrade.js";
import { RELEASE_SCENARIOS } from "./scenarios/index.js";

export const GAPS: readonly string[] = UPGRADE_BASELINE
  ? []
  : RELEASE_SCENARIOS.flatMap((scenario) => scenario.proves);
