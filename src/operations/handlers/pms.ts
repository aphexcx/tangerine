import { ApiError, notFound, OperationNotAppliedError } from "../../http/errors.js";
import {
  CreatePmsConnection,
  CurrentPmsConnection,
  IdParam,
  PmsConnectionList,
  PmsConnectionSchema,
  RotatePmsCredentials,
  SyncPmsConnection,
} from "../../http/schemas.js";
import {
  ConnectionError,
  type ConnectionView,
  connect,
  currentConnection,
  disconnect,
  getConnection,
  listConnections,
  refresh,
  rotateCredential,
} from "../../integrations/pms/connections.js";
import { defineOperation, type Operation, type OperationContext } from "../types.js";

const STATUS = {
  invalid: 422,
  credential_rejected: 422,
  vendor_unavailable: 503,
  conflict: 409,
  not_found: 404,
  not_configured: 503,
} as const;

function toApiError(err: unknown): unknown {
  if (!(err instanceof ConnectionError)) return err;
  const code = err.code === "invalid" ? "validation_error" : err.code;
  if (err.code !== "not_found" && err.code !== "vendor_unavailable") {
    return new OperationNotAppliedError(STATUS[err.code], code, err.message);
  }
  return new ApiError(STATUS[err.code], code, err.message);
}

async function mapped<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    throw toApiError(err);
  }
}

function pmsConnectionToJson(row: ConnectionView) {
  return {
    id: row.id,
    kind: row.kind,
    accountRef: row.accountRef,
    status: row.status,
    credentialHint: row.credentialHint,
    syncNextAt: row.syncNextAt.toISOString(),
    syncFullRequested: row.syncFullRequested,
    lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
    lastFullSyncAt: row.lastFullSyncAt?.toISOString() ?? null,
    lastError: row.lastError,
    createdAt: row.createdAt.toISOString(),
  };
}

function connectionDeps(ctx: OperationContext) {
  return {
    db: ctx.root,
    log: ctx.log,
    registry: ctx.services.pmsRegistry,
    keyring: ctx.config.PMS_CREDENTIAL_KEYS,
  };
}

export const pmsOperations: Operation[] = [
  defineOperation({
    id: "pms.current",
    propertyScope: "refused",
    summary: "Read the current PMS connection health",
    risk: "read",
    http: {
      method: "get",
      path: "/pms/current",
      tags: ["PMS connections"],
      errors: [401],
    },
    output: CurrentPmsConnection,
    handler: async (ctx) => {
      const row = await currentConnection(ctx.root, ctx.actor.orgId);
      if (!row || row.status === "disconnected") return { connection: null };
      return {
        connection: {
          id: row.id,
          kind: row.kind,
          status: row.status,
          lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
          error:
            row.status === "auth_failed"
              ? "authentication"
              : row.status === "paused"
                ? "paused"
                : row.lastError
                  ? "sync_failed"
                  : null,
        },
      };
    },
  }),

  defineOperation({
    id: "pms.connect",
    propertyScope: "refused",
    summary: "Connect a property management system",
    risk: "credential",
    notIdempotent: "credential",
    mcp: false,
    transactional: false,
    http: {
      method: "post",
      path: "/pms/connections",
      tags: ["PMS connections"],
      summary: "Connect a property management system",
      description:
        "Verifies the credential with the vendor, seals it, and schedules a full sync. One live connection per organization.",
      body: CreatePmsConnection,
      status: 201,
      errors: [401, 409, 422, 503],
    },
    output: PmsConnectionSchema,
    redact: ["credentials"],
    handler: async (ctx, input) => {
      const row = await mapped(
        connect(connectionDeps(ctx), ctx.actor.orgId, {
          kind: input.kind,
          accountRef: input.accountRef,
          credential: input.credentials,
        }),
      );
      return pmsConnectionToJson(row);
    },
    plan: async (_ctx, input) => ({
      kind: input.kind,
      accountRef: input.accountRef,
      effect: "verify the credential with the vendor and schedule a full sync",
    }),
  }),

  defineOperation({
    id: "pms.list",
    propertyScope: "refused",
    summary: "List connections with their sync health",
    risk: "read",
    http: {
      method: "get",
      path: "/pms/connections",
      tags: ["PMS connections"],
      summary: "List connections with their sync health",
      description: "Newest first, disconnected ones included",
      errors: [401],
    },
    unpaginated: true,
    output: PmsConnectionList,
    handler: async (ctx) => {
      const rows = await listConnections(ctx.root, ctx.actor.orgId);
      return { items: rows.map(pmsConnectionToJson) };
    },
  }),

  defineOperation({
    id: "pms.get",
    propertyScope: "refused",
    summary: "Read one connection",
    risk: "read",
    http: {
      method: "get",
      path: "/pms/connections/{id}",
      tags: ["PMS connections"],
      params: IdParam,
      description: "The connection",
      errors: [401, 404, 422],
    },
    output: PmsConnectionSchema,
    handler: async (ctx, input) => {
      const row = await mapped(getConnection(ctx.root, ctx.actor.orgId, input.id));
      if (!row) throw notFound("pms connection");
      return pmsConnectionToJson(row);
    },
  }),

  defineOperation({
    id: "pms.sync",
    propertyScope: "refused",
    summary: "Refresh a connection now",
    risk: "write",
    transactional: false,
    http: {
      method: "post",
      path: "/pms/connections/{id}/sync",
      tags: ["PMS connections"],
      summary: "Refresh now",
      description:
        "The next free sync worker picks the connection up. A pass already running finishes first.",
      params: IdParam,
      body: SyncPmsConnection,
      bodyOptional: true,
      status: 202,
      errors: [401, 404, 409, 422, 503],
    },
    output: PmsConnectionSchema,
    handler: async (ctx, input) => {
      const row = await mapped(refresh(ctx.root, ctx.actor.orgId, input.id, { full: input.full }));
      return pmsConnectionToJson(row);
    },
  }),

  defineOperation({
    id: "pms.rotate",
    propertyScope: "refused",
    summary: "Rotate the vendor credential",
    risk: "credential",
    notIdempotent: "credential",
    mcp: false,
    transactional: false,
    http: {
      method: "post",
      path: "/pms/connections/{id}/credentials",
      tags: ["PMS connections"],
      summary: "Rotate the vendor credential",
      description:
        "Verifies the new credential, then replaces the old one and reactivates the connection. A rejected credential leaves the old one in place. Revoke the old key in the vendor's own settings.",
      params: IdParam,
      body: RotatePmsCredentials,
      errors: [401, 404, 409, 422, 503],
    },
    output: PmsConnectionSchema,
    redact: ["credentials"],
    handler: async (ctx, input) => {
      const row = await mapped(
        rotateCredential(connectionDeps(ctx), ctx.actor.orgId, input.id, input.credentials),
      );
      return pmsConnectionToJson(row);
    },
    plan: async (ctx, input) => {
      const row = await mapped(getConnection(ctx.root, ctx.actor.orgId, input.id));
      if (!row) throw notFound("pms connection");
      return {
        connectionId: row.id,
        effect: "verify the new credential, then replace the old one",
      };
    },
  }),

  defineOperation({
    id: "pms.disconnect",
    propertyScope: "refused",
    summary: "Disconnect the property management system",
    risk: "destructive",
    http: {
      method: "delete",
      path: "/pms/connections/{id}",
      tags: ["PMS connections"],
      summary: "Disconnect",
      params: IdParam,
      status: 204,
      empty: true,
      description:
        "Disconnected: the credential is deleted and sync stops. Mirrored properties, units, residents and work orders stay.",
      errors: [401, 404, 422],
    },
    handler: async (ctx, input) => {
      await mapped(disconnect(ctx.root, ctx.actor.orgId, input.id));
      ctx.log.info(
        { orgId: ctx.actor.orgId, connectionId: input.id },
        "pms connection disconnected",
      );
      return null;
    },
    plan: async (ctx, input) => {
      const row = await mapped(getConnection(ctx.root, ctx.actor.orgId, input.id));
      if (!row) throw notFound("pms connection");
      return {
        connectionId: row.id,
        kind: row.kind,
        deletes:
          "the sealed credential; mirrored properties, units, residents and work orders stay",
      };
    },
  }),
];
