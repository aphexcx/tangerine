import type { PhoneType, PmsEntity, WorkOrderStatus } from "../../db/schema.js";
import type { Logger } from "../../logger.js";

export const MIRRORED_ENTITIES = [
  "property",
  "unit",
  "resident",
  "work_order",
] as const satisfies readonly PmsEntity[];
export type MirroredEntity = (typeof MIRRORED_ENTITIES)[number];

export type ChangeFeed =
  | { kind: "webhook"; fallbackPollMs: number }
  | { kind: "modified_since"; pollMs: number }
  | { kind: "snapshot"; pollMs: number }
  | { kind: "manual" };

export type MirrorCapability = {
  feed: ChangeFeed;
  deletes: "tombstone" | "absence_in_snapshot";
};

export type WriteCapability = { idempotency: "native_key" | "marker_search" | "none" };

export type CapabilityManifest = {
  mirror: Partial<Record<MirroredEntity, MirrorCapability>>;
  write: Partial<Record<"work_order" | "work_order_note", WriteCapability>>;
  atomicSnapshot?: boolean;
};

export type CanonicalRecord =
  | { entity: "property"; externalId: string; name: string; address: string }
  | { entity: "unit"; externalId: string; propertyExternalId: string; label: string }
  | {
      entity: "resident";
      externalId: string;
      name: string;
      firstName: string | null;
      email: string | null;
      phones: { raw: string; type: PhoneType }[];
      unitExternalId: string;
    }
  | {
      entity: "work_order";
      externalId: string;
      propertyExternalId: string;
      unitExternalId: string;
      status: Extract<WorkOrderStatus, "open" | "assigned" | "in_progress">;
      priority: "emergency" | "urgent" | "routine";
      title: string;
      description: string;
    };

export type RecordOf<E extends MirroredEntity> = Extract<CanonicalRecord, { entity: E }>;

export type SyncCursor = Record<string, string | number | boolean | null>;

export type PullPage<E extends MirroredEntity = MirroredEntity> = {
  records: RecordOf<E>[];
  deleted: string[];
  cursor: SyncCursor | null;
};

export type PullMode = "full" | "incremental";

export type ConnectorContext<C = unknown> = {
  accountRef: string;
  credential: C;
  log: Logger;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
  onHttpResult?: (statusClass: string) => void;
};

export interface PmsConnector<C = unknown> {
  readonly kind: string;
  readonly mappingVersion: number;
  readonly capabilities: CapabilityManifest;
  parseCredential(input: unknown): C;
  credentialHint(credential: C): string;
  parseAccountRef(input: string): string;
  verify(ctx: ConnectorContext<C>): Promise<void>;
  verifyResident?(
    ctx: ConnectorContext<C>,
    input: { residentExternalId: string; unitExternalId: string; name: string },
  ): Promise<boolean>;
  pull<E extends MirroredEntity>(
    ctx: ConnectorContext<C>,
    entity: E,
    mode: PullMode,
    cursor: SyncCursor | null,
  ): AsyncIterable<PullPage<E>>;
  workOrderOutcome?(ctx: ConnectorContext<C>, externalId: string): Promise<WorkOrderOutcome>;
}

export type WorkOrderOutcome = "open" | "resolved" | "canceled" | "hidden" | "not_found";

export type ConnectorErrorKind = "auth" | "rate_limited" | "unavailable" | "invalid" | "not_found";

export class ConnectorError extends Error {
  constructor(
    readonly kind: ConnectorErrorKind,
    message: string,
    readonly opts: {
      statusCode?: number;
      retryAfterMs?: number;
      method?: "GET";
      code?: "buildium_opt_in_required";
    } = {},
  ) {
    super(message);
    this.name = "ConnectorError";
  }
}
