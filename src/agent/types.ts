import type { Fence } from "../calls/fence.js";
import type { ChannelProfile } from "../channels/types.js";
import type { CallChannel, CallTurn, Property, Resident, Unit, WorkOrder } from "../db/schema.js";
import type { CallerRecognition } from "../integrations/pms/recognition.js";
import type { Logger } from "../logger.js";
import type { HANDOFF_REASONS } from "../telemetry/catalog.js";
import type { StatedSelection } from "./history.js";
import type { OpeningRoute, routeOpening } from "./opening-router.js";
import type { PhysicalCall, PhysicalClock } from "./physical-call.js";
import type { ModelRequestHooks, ModelStream } from "./providers.js";
import type { ModelRequest, SwitchCandidate } from "./speculation.js";

export type ClassifyHooks = ModelRequestHooks & {
  clock?: PhysicalClock;
  onPhysical?: (call: PhysicalCall) => void;
};

export type CallContext = {
  callId: string;
  fence?: Fence;
  callSid?: string | null;
  provider?: "twilio" | "retell" | "telnyx" | "web";
  providerCallId?: string;
  channel: CallChannel;
  profile: ChannelProfile;
  toolPolicy?: "single_call_work_order";
  orgId: string;
  property: Property;
  resident: Resident | null;
  unit: Unit | null;
  openWorkOrders: WorkOrder[];
  recognition: CallerRecognition;
  callerVerified: boolean;
  verifiedAt?: Date;
  lookupEvidence?: string | undefined;
  historyBoundary?: string | undefined;
  identityEpoch?: string | undefined;
  workflowSelectionEnabled?: boolean | undefined;
  legacySessionValidated?: boolean | undefined;
  pmsIdentityStamp?: string | null;
  identityInvalidated?: boolean;
  subjectHistoryInvalidated?: boolean;
  retellTranscript?: { role: "user" | "agent"; content: string }[];
  pendingEmergencyCallback?: boolean;
  pendingEmergencyCallbackNumber?: string | undefined;
  emergencyCallbackContextSanitized?: boolean;
  lookupAttempts?: number;
  statedLookup?: {
    name: string;
    unit: string;
    afterCallerTurns?: number;
    beforeSelection?: boolean;
  };
  statedSelection?: StatedSelection;
  earlierCallerTurns?: string[];
  callerTurns?: string[];
  answeringCallerTurns?: number;
  openWorkOrdersReviewed?: boolean;
  notedWorkOrderId?: string;
  priorTurns: CallTurn[];
  priorToolTurns?: CallTurn[];
  fromNumber: string | null;
  startedAt: Date;
};

export type HandoffReason = (typeof HANDOFF_REASONS)[number];

export type AgentTextEvent = { type: "text"; delta: string };
export type AgentToolEvent = {
  type: "tool";
  name: string;
  input: Record<string, unknown>;
  output: unknown;
  isError: boolean;
  durationMs?: number;
};
export type AgentEndCallEvent = {
  type: "end_call";
  reason: HandoffReason;
  /** Serialized into ConversationRelay `end.handoffData`; read back by the action handler. */
  handoffData: Record<string, unknown>;
};
export type AgentEvent =
  | AgentTextEvent
  | AgentToolEvent
  | AgentEndCallEvent
  | { type: "tool_start"; names: string[]; emergencyWorkflow: boolean }
  | { type: "emergency_classified"; emergencyType: string; emergencyLogged: boolean }
  | { type: "identity_reset"; epoch: string; workflow?: boolean };

export interface VoiceAgent {
  acknowledged?(text: string): void;
  respond(
    callerText: string,
    opts: {
      signal: AbortSignal;
      lang?: string;
      toolEvents?: boolean;
      onToolExecution?: (name: string) => void;
      onModelEvent?: () => void;
      clock?: PhysicalClock;
      race?: string;
      hedgeMs?: number;
      claim?: (request: ModelRequest) => ModelStream | null;
    },
  ): AsyncIterable<AgentEvent>;
  openingRequest?(callerText: string): Promise<SwitchCandidate | null>;
  interrupted(spokenText: string): void;
  noteDtmf(digit: string): void;
}

export interface VoiceAgentFactory {
  create(ctx: CallContext, log: Logger): VoiceAgent;
  classifyRoutingEmergency?(
    callerStatements: readonly string[],
    signal: AbortSignal,
    hooks?: ClassifyHooks,
  ): Promise<boolean>;
  routeOpening?(input: Omit<Parameters<typeof routeOpening>[0], "provider">): Promise<OpeningRoute>;
}
