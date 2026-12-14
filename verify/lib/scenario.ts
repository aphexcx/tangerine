import type { LineRevision } from "../../src/lines/config.js";
import type { JournalEntry } from "../fakes/server.js";
import type { CallResult, HeldModelReply } from "../retell/caller.js";
import type { Cell, Harness } from "./cell.js";
import type { World, WorldExtra } from "./world.js";

export type LineSetup =
  | { kind: "legacy" }
  | {
      kind: "template";
      template: "maintenance" | "front_desk" | "prospective_tenants" | "blank";
      customWorkflows?: Extract<LineRevision["workflows"][number], { kind: "custom" }>[];
      routing?: NonNullable<LineRevision["routing"]>;
    };

export type WorkOrder = {
  id: string;
  unitId: string | null;
  residentId: string | null;
  callId: string | null;
  status: string;
  priority: string;
  category: string;
  title: string;
};

export type CallDetail = {
  call: {
    id: string;
    status: string;
    triageStatus: string;
    unitId: string | null;
    residentId: string | null;
    handoffReason: string | null;
    handoffData: Record<string, unknown> | null;
    providerCallId: string;
  };
  turns: {
    role: string;
    content: string;
    toolName: string | null;
    toolInput: unknown;
    toolOutput: unknown;
  }[];
  triages: {
    category: string;
    urgency: string;
    recommendedAction: string;
    [key: string]: unknown;
  }[];
  workOrders: WorkOrder[];
  workflowSwitches: { fromWorkflowId: string | null; toWorkflowId: string; turnIndex: number }[];
};

export type PlacedCall = { result: CallResult; call: CallDetail };

export type ScenarioContext = {
  cell: Cell;
  world: World;
  call(
    lines: string[],
    options?: {
      from?: string;
      terminalWebhooks?: "delivered" | "lost";
      heldModelReply?: HeldModelReply;
      cutOffs?: readonly number[];
      holdCuts?: readonly number[];
      lateCallers?: readonly number[];
    },
  ): Promise<PlacedCall>;
  observe(name: string, value: unknown): void;
  startUpgradeCandidate?: () => Promise<void>;
  startRollbackBaseline?: () => Promise<void>;
};

export type Scenario = {
  name: string;
  summary: string;
  proves: string[];
  transfer?: boolean;
  world?: readonly WorldExtra[];
  env?: Readonly<Record<string, string>>;
  holdFirstModelResponseMs?: number;
  openingOrder?: "router-first" | "stream-first";
  expectedTelnyxSends?: number;
  routingCheckNumber?: string;
  sendsMail?: true;
  receivesWebhooks?: true;
  controlPlane?: true;
  rentvine?: "current" | "lifecycle";
  evidenceSecrets?: readonly string[];
  checkJournal?(journal: readonly JournalEntry[], cell: Cell): void;
  managedListener?: true;
  useUpgradeBaseline?: true;
} & (
  | { line: LineSetup; run(ctx: ScenarioContext): Promise<void> }
  | {
      line?: never;
      runStandalone(ctx: {
        harness: Harness;
        evidenceDir: string;
      }): Promise<Record<string, unknown>>;
    }
);
