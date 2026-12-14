import { EMERGENCY_TYPES } from "../../src/agent/emergency-lifecycle.js";
import { builtinWorkflow, customWorkflow } from "../../src/lines/config.js";
import { OPERATIONS } from "../../src/operations/registry.js";
import { FEATURES } from "../features.js";
import { GAPS } from "../gaps.js";
import type { Scenario } from "./scenario.js";

export function derivedCapabilities(): Map<string, string> {
  const derived = new Map<string, string>();
  for (const id of builtinWorkflow.shape.builtinId.options)
    derived.set(`voice.workflow.${id}`, "voice-workflows");
  for (const outcome of customWorkflow.shape.outcome.options)
    derived.set(`voice.workflow.custom.${outcome}`, "voice-workflows");
  for (const type of EMERGENCY_TYPES) derived.set(`emergency.${type}`, "emergencies");
  for (const op of OPERATIONS) {
    if (op.localOnly) derived.set(`cli.${op.id}`, "api-and-mcp");
    else {
      if (op.http) derived.set(`api.${op.id}`, "api-and-mcp");
      if (op.mcp) derived.set(`mcp.${op.id}`, "api-and-mcp");
    }
  }
  return derived;
}

export type CoverageReport = {
  capabilities: number;
  covered: number;
  gaps: string[];
  problems: string[];
};

export function coverage(scenarios: readonly Scenario[]): CoverageReport {
  const listed = new Map<string, string>();
  for (const feature of FEATURES)
    for (const id of Object.keys(feature.capabilities)) listed.set(id, feature.id);
  for (const [id, feature] of derivedCapabilities()) listed.set(id, feature);
  const proven = new Map<string, string[]>();
  for (const scenario of scenarios)
    for (const id of scenario.proves) proven.set(id, [...(proven.get(id) ?? []), scenario.name]);
  const problems: string[] = [];
  for (const order of ["router-first", "stream-first"] as const) {
    if (!scenarios.some((s) => s.openingOrder === order))
      problems.push(`missing-opening-order-coverage: no scenario exercises ${order}`);
  }
  for (const scenario of scenarios) {
    if (
      scenario.line?.kind === "template" &&
      scenario.env?.RETELL_OPENING_ROUTER !== "false" &&
      !scenario.openingOrder
    )
      problems.push(`missing-opening-order: ${scenario.name}`);
  }
  for (const [id, names] of proven)
    if (!listed.has(id)) problems.push(`${names.join(", ")} proves ${id}, which no feature lists`);
  for (const id of GAPS) {
    if (!listed.has(id)) problems.push(`gap ${id} is not a capability`);
    if (proven.has(id))
      problems.push(
        `gap ${id} is proven by ${proven.get(id)?.join(", ")}; remove it from verify/gaps.ts`,
      );
  }
  const gaps = new Set(GAPS);
  for (const id of listed.keys())
    if (!proven.has(id) && !gaps.has(id))
      problems.push(`${id} has no scenario and is not a declared gap`);
  return {
    capabilities: listed.size,
    covered: [...listed.keys()].filter((id) => proven.has(id)).length,
    gaps: [...gaps],
    problems,
  };
}
