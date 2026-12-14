import { z } from "@hono/zod-openapi";
import { AUDIT_OUTCOMES } from "../../db/schema.js";
import { ApiError, forbidden, notFound } from "../../http/errors.js";
import { cursorFromQuery } from "../../http/pagination.js";
import { invalidReference, PropertyIdList } from "../../http/schemas.js";
import { createApiKey, listApiKeys, revokeApiKey } from "../../storage/api-keys.js";
import { listAuditEntries } from "../../storage/audit.js";
import { databaseProbe } from "../../storage/health.js";
import { getOrganization } from "../../storage/organizations.js";
import { orgPropertyIds } from "../../storage/properties.js";
import { apiKeyToJson, auditToJson } from "../../storage/serialize.js";
import { defineOperation, type Operation } from "../types.js";

const auditOutput = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      orgId: z.string().nullable(),
      surface: z.string(),
      principal: z.string(),
      keyId: z.string().nullable(),
      operationId: z.string(),
      risk: z.string(),
      targetIds: z.array(z.string()).nullable(),
      outcome: z.enum(AUDIT_OUTCOMES),
      statusCode: z.number().int().nullable(),
      errorCode: z.string().nullable(),
      idempotencyKey: z.string().nullable(),
      approvalId: z.string().nullable(),
      requestId: z.string().nullable(),
      ip: z.string().nullable(),
      detail: z.record(z.string(), z.unknown()).nullable(),
      createdAt: z.iso.datetime(),
    }),
  ),
  nextCursor: z.string().nullable(),
});

export const localOperations: Operation[] = [
  defineOperation({
    id: "apikey.create",
    propertyScope: "refused",
    summary: "Mint an API key",
    risk: "credential",
    notIdempotent: "credential",
    localOnly: true,
    cli: ["apikey", "create"],
    flags: z.object({
      name: z.string().trim().min(1),
      scopes: z
        .union([z.string(), z.array(z.enum(["read", "write", "admin"]))])
        .optional()
        .transform((value) =>
          value === undefined
            ? undefined
            : typeof value === "string"
              ? (value.split(",").map((scope) => scope.trim()) as ("read" | "write" | "admin")[])
              : value,
        ),
      "expires-at": z.string().datetime({ offset: true }).optional(),
      "property-ids": PropertyIdList.optional(),
    }),
    handler: async (ctx, input) => {
      const org = await getOrganization(ctx.db, ctx.actor.orgId);
      if (!org) throw notFound("organization");
      if (ctx.actor.propertyIds !== null)
        throw forbidden("An organization-wide key is required to mint an API key");
      const propertyIds = input["property-ids"];
      if (propertyIds) {
        const known = await orgPropertyIds(ctx.db, ctx.actor.orgId, propertyIds);
        if (known.length !== propertyIds.length)
          throw invalidReference(
            "property-ids",
            "property-ids must name properties of this organization",
          );
      }
      const scopes = input.scopes;
      if (
        scopes &&
        (!scopes.length || !scopes.every((scope) => ["read", "write", "admin"].includes(scope)))
      ) {
        throw new ApiError(422, "validation_error", "scopes must name read, write or admin");
      }
      const { row, key } = await createApiKey(ctx.db, ctx.actor.orgId, input.name, {
        scopes,
        ...(propertyIds ? { propertyIds } : {}),
        ...(input["expires-at"] ? { expiresAt: new Date(input["expires-at"]) } : {}),
      });
      return {
        apiKeyId: row.id,
        apiKey: key,
        scopes: row.scopes,
        ...(row.propertyIds ? { propertyIds: row.propertyIds } : {}),
      };
    },
  }),

  defineOperation({
    id: "apikey.list",
    propertyScope: "refused",
    summary: "List live API keys",
    risk: "read",
    localOnly: true,
    cli: ["apikey", "list"],
    unpaginated: true,
    handler: async (ctx) => {
      const rows = await listApiKeys(ctx.db, ctx.actor.orgId);
      return { items: rows.map(apiKeyToJson) };
    },
  }),

  defineOperation({
    id: "apikey.revoke",
    propertyScope: "refused",
    summary: "Revoke an API key",
    risk: "credential",
    notIdempotent: "credential",
    localOnly: true,
    cli: ["apikey", "revoke"],
    flags: z.object({ id: z.uuid() }),
    handler: async (ctx, input) => {
      const row = await revokeApiKey(ctx.db, ctx.actor.orgId, input.id);
      return { apiKeyId: row.id, revoked: true };
    },
  }),

  defineOperation({
    id: "audit.list",
    propertyScope: "refused",
    summary: "Read the audit trail, newest first",
    risk: "read",
    localOnly: true,
    cli: ["audit", "list"],
    output: auditOutput,
    flags: z.object({
      limit: z.coerce.number().int().min(1).max(200).default(50),
      cursor: z.string().optional(),
      operation: z.string().optional(),
      actor: z.uuid().optional(),
      outcome: z.enum(AUDIT_OUTCOMES).optional(),
    }),
    handler: async (ctx, input) => {
      const { items, nextCursor } = await listAuditEntries(ctx.db, ctx.actor.orgId, {
        limit: input.limit,
        cursor: cursorFromQuery(input.cursor),
        operationId: input.operation,
        keyId: input.actor,
        outcome: input.outcome,
      });
      return { items: items.map(auditToJson), nextCursor };
    },
  }),

  defineOperation({
    id: "doctor",
    propertyScope: "refused",
    summary: "Check the store, its schema and the configuration",
    risk: "read",
    localOnly: true,
    instanceWide: true,
    cli: ["doctor"],
    unpaginated: true,
    handler: async (ctx) => {
      const probe = await databaseProbe(ctx.db);
      const org = ctx.actor.orgId ? await getOrganization(ctx.db, ctx.actor.orgId) : null;
      return {
        database: probe.ok ? "ok" : "unreachable",
        schemaVersion: probe.schemaVersion,
        org: org ? { id: org.id, name: org.name } : null,
        telephony: ctx.config.TELEPHONY_PROVIDER,
        serviceState: ctx.config.SERVICE_STATE,
      };
    },
  }),
];
