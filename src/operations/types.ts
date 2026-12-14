import { z } from "@hono/zod-openapi";
import type {
  Event as CallReviewEvent,
  State as CallReviewState,
} from "../calls/call-review-lifecycle.js";
import type { Config } from "../config.js";
import type { Db, Tx } from "../db/client.js";
import type { ConnectorRegistry } from "../integrations/pms/sync.js";
import type { Logger } from "../logger.js";
import type { Metrics } from "../metrics.js";
import type { TriageRunner } from "../triage/types.js";
import type { TransitionRecord as ResidentImportTransition } from "./resident-import-lifecycle.js";

export const RISKS = ["read", "write", "destructive", "credential", "routing"] as const;
export type Risk = (typeof RISKS)[number];

export const SCOPES = ["read", "write", "admin"] as const;
export type Scope = (typeof SCOPES)[number];

export type PropertyScope = "refused" | "gate" | "related-gate" | "handler" | "control-plane";

export const NOT_IDEMPOTENT = [
  "credential",
  "secret-response",
  "creates-nothing",
  "row-keys",
  "instance-wide",
] as const;
export type NotIdempotent = (typeof NOT_IDEMPOTENT)[number];

export function scopeForRisk(risk: Risk): Scope {
  return risk === "read" ? "read" : risk === "write" ? "write" : "admin";
}

export type Surface = "http" | "cli-local" | "cli-remote" | "mcp";

export type Actor = {
  surface: Surface;
  orgId: string;
  keyId: string | null;
  scopes: readonly Scope[];
  propertyIds: readonly string[] | null;
  requestId?: string | undefined;
  ip?: string | undefined;
};

export function isLocalOperator(actor: Actor): boolean {
  return actor.keyId === null && (actor.surface === "cli-local" || actor.surface === "mcp");
}

export type OperationDb = Db | Tx;

export type OperationServices = {
  triage: TriageRunner;
  metrics: Metrics;
  pmsRegistry: ConnectorRegistry;
};

export type OperationContext<Handle extends OperationDb = OperationDb> = {
  workOrderTransitions: Array<{
    id: string;
    from: import("../work-orders/work-order-lifecycle.js").State;
    event: import("../work-orders/work-order-lifecycle.js").Event;
    to: import("../work-orders/work-order-lifecycle.js").State;
    actor: string;
  }>;
  db: Handle;
  root: Db;
  services: OperationServices;
  config: Config;
  log: Logger;
  actor: Actor;
  requestId: string | undefined;
  idempotencyKey: string | undefined;
  dryRun: boolean;
  callReviewTransition: {
    current?: { id: string; from: CallReviewState; event: CallReviewEvent; to: CallReviewState };
  };
  residentImportTransitions: ResidentImportTransition[];
};

export type HttpMethod = "get" | "post" | "put" | "patch" | "delete";
export type ZodShape = z.ZodRawShape;

export type HttpParts = { params?: unknown; query?: unknown; body?: unknown };

export type HttpBinding = {
  method: HttpMethod;
  path: string;
  tags: string[];
  summary?: string | undefined;
  status: number;
  description?: string | undefined;
  errors?: readonly number[] | undefined;
  empty?: boolean | undefined;
  bodyOptional?: boolean | undefined;
  params?: z.ZodObject<z.ZodRawShape> | undefined;
  query?: z.ZodObject<z.ZodRawShape> | undefined;
  body?: z.ZodType | undefined;
};

export type Operation = {
  id: string;
  summary: string;
  risk: Risk;
  scope: Scope;
  propertyScope: PropertyScope;
  bridge?: { audience: string; path: string; unavailable: string } | undefined;
  idempotencyKey?: "required" | "optional" | undefined;
  anyKey?: boolean | undefined;
  strictInput: boolean;
  input: z.ZodType;
  validate: z.ZodType | undefined;
  output: z.ZodType | null;
  http: HttpBinding | undefined;
  localOnly: boolean;
  instanceWide: boolean;
  mcp: boolean;
  cli: readonly string[] | null | undefined;
  idempotent: boolean;
  notIdempotent: NotIdempotent | undefined;
  externalIdempotency: boolean;
  transactional: boolean;
  unpaginated: boolean;
  redact: readonly string[] | undefined;
  plan: ((ctx: OperationContext, input: unknown) => Promise<unknown>) | undefined;
  afterCommit: ((ctx: OperationContext, output: unknown) => Promise<unknown>) | undefined;
  run: (ctx: OperationContext, input: unknown) => Promise<unknown>;
};

type Infer<T> = T extends z.ZodType ? z.infer<T> : Record<never, never>;
type MergedInput<P, Q, B> = Infer<P> & Infer<Q> & Infer<B>;
type Obj = z.ZodObject<z.ZodRawShape>;

export type OperationSpec<P, Q, B, Out> = {
  id: string;
  summary: string;
  risk: Risk;
  scope?: Scope;
  propertyScope: PropertyScope;
  bridge?: { audience: string; path: string; unavailable: string };
  idempotencyKey?: "required" | "optional";
  anyKey?: boolean;
  http?: Omit<HttpBinding, "status" | "params" | "query" | "body"> & {
    status?: number;
    params?: P;
    query?: Q;
    body?: B;
  };
  flags?: B;
  localOnly?: boolean;
  instanceWide?: true;
  mcp?: false;
  cli?: readonly string[] | null;
  notIdempotent?: NotIdempotent;
  externalIdempotency?: boolean;
  transactional?: boolean;
  unpaginated?: boolean;
  redact?: readonly string[];
  output?: z.ZodType<Out>;
  validate?: z.ZodType;
  strictInput?: boolean;
  plan?: (ctx: OperationContext, input: MergedInput<P, Q, B>) => Promise<unknown>;
  afterCommit?: (ctx: OperationContext, output: Out) => Promise<Out>;
  handler: (ctx: OperationContext, input: MergedInput<P, Q, B>) => Promise<Out>;
};

export function defineOperation<
  P extends Obj | undefined,
  Q extends Obj | undefined,
  B extends Obj | undefined,
  Out,
>(spec: OperationSpec<P, Q, B, Out>): Operation {
  const params = spec.http?.params;
  const query = spec.http?.query;
  const body = spec.http?.body ?? spec.flags;
  const shape = {
    ...(params?.shape ?? {}),
    ...(query?.shape ?? {}),
    ...(body?.shape ?? {}),
  };
  const strictBody = body instanceof z.ZodObject && body.def.catchall instanceof z.ZodNever;
  let merged = (spec.strictInput || strictBody
    ? z.strictObject(shape)
    : z.object(shape)) as unknown as z.ZodType<MergedInput<P, Q, B>>;
  if (body?.meta()?.anyOf !== undefined) {
    merged = merged.meta({ anyOf: body.meta()?.anyOf });
  }

  const status = spec.http?.status ?? 200;
  const afterCommit = spec.afterCommit;
  return {
    id: spec.id,
    summary: spec.summary,
    risk: spec.risk,
    scope: spec.scope ?? scopeForRisk(spec.risk),
    propertyScope: spec.propertyScope,
    bridge: spec.bridge,
    idempotencyKey: spec.idempotencyKey,
    anyKey: spec.anyKey,
    strictInput: spec.strictInput || strictBody,
    input: merged,
    validate: spec.validate,
    output: spec.output ?? null,
    http: spec.http
      ? {
          method: spec.http.method,
          path: spec.http.path,
          tags: spec.http.tags,
          status,
          description: spec.http.description,
          errors: spec.http.errors,
          empty: spec.http.empty,
          bodyOptional: spec.http.bodyOptional,
          params: params as z.ZodObject<z.ZodRawShape> | undefined,
          query: query as z.ZodObject<z.ZodRawShape> | undefined,
          body: body as z.ZodType | undefined,
        }
      : undefined,
    localOnly: spec.localOnly ?? false,
    instanceWide: spec.instanceWide ?? false,
    mcp: spec.mcp !== false,
    cli: spec.cli,
    idempotent: spec.risk !== "read" && spec.notIdempotent === undefined,
    notIdempotent: spec.notIdempotent,
    externalIdempotency: spec.externalIdempotency ?? false,
    transactional: spec.transactional ?? true,
    unpaginated: spec.unpaginated ?? false,
    redact: spec.redact,
    plan: spec.plan as ((ctx: OperationContext, input: unknown) => Promise<unknown>) | undefined,
    afterCommit: afterCommit ? (ctx, output) => afterCommit(ctx, output as Out) : undefined,
    run: async (ctx, input) => spec.handler(ctx, input as MergedInput<P, Q, B>),
  };
}

const VERBS: Record<string, string> = { get: "show" };
const RESOURCES: Record<string, string> = { organization: "org", work_order: "work-order" };

export function cliWords(op: Operation): readonly string[] | null {
  if (op.cli !== undefined) return op.cli;
  const segments = op.id.split(".");
  return segments.map((segment, index) => {
    if (index === segments.length - 1) return VERBS[segment] ?? segment;
    return RESOURCES[segment] ?? segment;
  });
}

export function mcpToolName(op: Operation): string {
  return op.id.replace(/[.-]/g, "_");
}
