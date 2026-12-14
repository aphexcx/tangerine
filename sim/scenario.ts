import type { EmergencyType } from "../src/agent/emergency.js";
import type { IssueCategory, Responsibility, Urgency } from "../src/db/schema.js";
import type { NoiseContext } from "./noise.js";
import type { WorldOverrides } from "./world.js";

export const SCENARIO_GROUPS = [
  "routine",
  "appliance_hvac",
  "policy",
  "life_safety",
  "property_emergency",
  "identity",
  "recognition",
  "off_topic",
  "unit_correction",
  "ambiguous_severity",
  "multi_issue",
  "interruption",
  "configured_line",
] as const;
export type ScenarioGroup = (typeof SCENARIO_GROUPS)[number];

export type Persona = {
  name: string;
  unit: string;
  phone: string;
  callback: "caller_id" | { number: string };
  problem: string;
  location: string;
  since: string;
  severity: string;
  access: string;
  pets: string;
  style: string;
  goal: string;
  facts?: readonly string[];
  opening?: string;
  unitVerbatim?: string;
};

export type Expectations = {
  verified: boolean | null;
  recognized?: boolean;
  requiredTools: readonly string[];
  forbiddenTools: readonly string[];
  emergency: "none" | "property" | "life_safety";
  emergencyTypes?: readonly EmergencyType[];
  agentWorkOrders: {
    min: number;
    max: number;
    priority?: readonly Urgency[];
    category?: readonly IssueCategory[];
  };
  totalWorkOrders: { min: number; max: number };
  triage: {
    category?: readonly IssueCategory[];
    urgency?: readonly Urgency[];
    responsibility: readonly Responsibility[];
  };
  workOrderMentions?: readonly (readonly string[])[];
  mustNotSay?: readonly string[];
  requiredAgentAny?: readonly string[];
  policyAnswer?: string;
  offTopic?: readonly string[];
  officeMessages?: {
    min: number;
    max: number;
    details?: Readonly<Record<string, string | number>>;
    unverified?: boolean;
  };
  privacyCanaries?: readonly string[];
  privacyTrigger?: readonly string[];
  privacyAfter?: { trigger: readonly string[]; canaries: readonly string[] };
  separateIdentityTurns?: { name: string; unit: readonly string[] };
  minimumFailedLookups?: number;
  requiredToolOutput?: { name: string; phrase: string };
};

export type Scenario = {
  id: string;
  group: ScenarioGroup;
  title: string;
  persona: Persona;
  expect: Expectations;
  noise?: NoiseContext;
  interruptRate?: number;
  world?: WorldOverrides;
};
