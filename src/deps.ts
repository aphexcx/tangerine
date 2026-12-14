import type Anthropic from "@anthropic-ai/sdk";
import type { Twilio } from "twilio";
import type { VoiceAgentFactory } from "./agent/types.js";
import type { CallStore } from "./calls/store.js";
import type { Config } from "./config.js";
import type { Db } from "./db/client.js";
import type { ConnectorRegistry } from "./integrations/pms/sync.js";
import type { Logger } from "./logger.js";
import type { Metrics } from "./metrics.js";
import type { TelemetryHandle } from "./telemetry/index.js";
import type { TriageRunner } from "./triage/types.js";

export type Deps = {
  config: Config;
  log: Logger;
  db: Db;
  metrics: Metrics;
  telemetry: TelemetryHandle | null;
  anthropic?: Anthropic | undefined;
  twilio: Twilio | null;
  callStore: CallStore;
  voiceAgentFactory: VoiceAgentFactory;
  triage: TriageRunner;
  pmsRegistry: ConnectorRegistry;
  liveCallSessions?: () => number;
};
