import { z } from "@hono/zod-openapi";
import { OperationNotAppliedError } from "../../http/errors.js";
import {
  builtinWorkflow as builtin,
  customWorkflow as custom,
  lineRevisionShape,
  validateLineRevision,
} from "../../lines/config.js";
import { lineBridge } from "../bridge-services.js";
import { bridgeRequest } from "../control-plane-bridge.js";
import { defineOperation, type Operation, type OperationContext } from "../types.js";

const id = z.object({ id: z.uuid() });
const version = z.number().int().nonnegative().safe();
const identifier = z.string().min(1).max(100);
const revision = z.strictObject(lineRevisionShape.shape).openapi("LineRevision");
const applied = z.object({ lineId: identifier, revision: z.number().int().positive() }).nullable();
const outputRevision = revision.strip().extend({
  template: revision.shape.template.unwrap().strip().optional(),
  workflows: z
    .array(
      z.discriminatedUnion("kind", [
        builtin.strip(),
        custom.strip().extend({ details: z.array(custom.shape.details.element.strip()).max(10) }),
      ]),
    )
    .max(20),
});
const runtime = z.object({
  state: z.enum(["loaded", "maintenance", "invalid", "validation_unavailable", "unknown"]),
  line: applied,
  unavailableDocuments: z.boolean(),
});
const detail = z
  .object({
    resourceId: z.uuid(),
    version,
    draft: outputRevision.nullable(),
    published: outputRevision.nullable(),
    applied,
    appliedStatus: z.enum(["reconciled", "unknown"]),
    runtime,
  })
  .openapi("LineDetail");
const appliedOutput = z
  .object({
    resourceId: z.uuid(),
    publishedRevision: z.number().int().positive().nullable(),
    applied,
    appliedStatus: z.enum(["reconciled", "unknown"]),
    runtime,
  })
  .openapi("LineApplied");
const listOutput = z
  .object({
    lines: z.array(
      z.object({
        resourceId: z.uuid(),
        phoneNumber: z.string(),
        propertyId: z.string().nullable(),
      }),
    ),
    nextCursor: z.string().nullable(),
  })
  .openapi("LineList");

async function send(
  ctx: OperationContext,
  method: "GET" | "PUT" | "POST",
  suffix: string,
  body?: unknown,
) {
  if (method !== "GET" && (!ctx.idempotencyKey || !/^[\x21-\x7e]{1,128}$/.test(ctx.idempotencyKey)))
    throw new OperationNotAppliedError(
      400,
      "invalid_idempotency_key",
      "A valid Idempotency-Key is required",
    );
  return bridgeRequest(ctx.config, ctx.actor, {
    bridge: lineBridge,
    method,
    suffix,
    body,
    ...(ctx.idempotencyKey ? { idempotencyKey: ctx.idempotencyKey } : {}),
    requestId: ctx.requestId ?? crypto.randomUUID(),
  });
}

export const lineOperations: Operation[] = [
  defineOperation({
    id: "lines.list",
    propertyScope: "control-plane",
    bridge: lineBridge,
    summary: "List accessible lines before choosing one to read or edit.",
    risk: "read",
    transactional: false,
    http: {
      method: "get",
      path: "/lines",
      tags: ["lines"],
      query: z.object({
        limit: z.coerce.number().int().min(1).max(100).default(20),
        cursor: z.string().min(1).optional(),
      }),
      errors: [400, 401, 403, 429, 503],
    },
    output: listOutput,
    handler: async (ctx, input) => {
      const query = new URLSearchParams({ limit: String(input.limit) });
      if (input.cursor) query.set("cursor", input.cursor);
      return send(ctx, "GET", `?${query}`);
    },
  }),
  defineOperation({
    id: "lines.get",
    propertyScope: "control-plane",
    bridge: lineBridge,
    summary: "Read a line and its version before editing; applied status is observed separately.",
    risk: "read",
    transactional: false,
    http: {
      method: "get",
      path: "/lines/{id}",
      tags: ["lines"],
      params: id,
      errors: [400, 401, 403, 404, 429, 503],
    },
    output: detail,
    handler: async (ctx, input) => send(ctx, "GET", `/${input.id}`),
  }),
  defineOperation({
    id: "lines.save-draft",
    propertyScope: "control-plane",
    bridge: lineBridge,
    idempotencyKey: "required",
    summary:
      "Save a complete draft without changing live calls. Read the line and its version first. Idempotency results expire after 24 hours.",
    risk: "routing",
    transactional: false,
    externalIdempotency: true,
    plan: async (_ctx, input) => ({
      action: "save_draft",
      resourceId: input.id,
      expectedVersion: input.expectedVersion,
      validated: false,
    }),
    http: {
      method: "put",
      path: "/lines/{id}/draft",
      tags: ["lines"],
      params: id,
      body: z.object({ expectedVersion: version, line: revision }).strict(),
      errors: [400, 401, 403, 404, 409, 422, 429, 503],
    },
    output: detail,
    handler: async (ctx, input) => {
      try {
        const collections = new Set(
          input.line.workflows.flatMap((workflow) => workflow.collectionIds),
        );
        const line = validateLineRevision(input.line, collections);
        if (
          line.routing?.departments.some((department) =>
            ctx.config.RETELL_BINDINGS.some((binding) => binding.phoneNumber === department.number),
          )
        )
          throw new Error("Destination is a workspace line");
      } catch {
        throw new OperationNotAppliedError(
          422,
          "validation_failed",
          "Invalid line revision or routing destination",
        );
      }
      return send(ctx, "PUT", `/${input.id}/draft`, {
        expectedVersion: input.expectedVersion,
        line: input.line,
      });
    },
  }),
  defineOperation({
    id: "lines.publish",
    propertyScope: "control-plane",
    bridge: lineBridge,
    idempotencyKey: "required",
    summary:
      "Publish the saved draft at the expected version. Acceptance is not proof of application; check applied status afterward. Idempotency results expire after 24 hours.",
    risk: "routing",
    transactional: false,
    externalIdempotency: true,
    plan: async (_ctx, input) => ({
      action: "publish",
      resourceId: input.id,
      expectedVersion: input.expectedVersion,
      validated: false,
    }),
    http: {
      method: "post",
      path: "/lines/{id}/publish",
      tags: ["lines"],
      params: id,
      body: z.object({ expectedVersion: version }).strict(),
      errors: [400, 401, 403, 404, 409, 422, 429, 503],
    },
    output: detail,
    handler: async (ctx, input) =>
      send(ctx, "POST", `/${input.id}/publish`, { expectedVersion: input.expectedVersion }),
  }),
  defineOperation({
    id: "lines.get-applied",
    propertyScope: "control-plane",
    bridge: lineBridge,
    summary: "Check whether the published line has reached the cell; unknown is not success.",
    risk: "read",
    transactional: false,
    http: {
      method: "get",
      path: "/lines/{id}/applied",
      tags: ["lines"],
      params: id,
      errors: [400, 401, 403, 404, 429, 503],
    },
    output: appliedOutput,
    handler: async (ctx, input) => send(ctx, "GET", `/${input.id}/applied`),
  }),
];
