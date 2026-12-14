import { z } from "@hono/zod-openapi";
import { OperationNotAppliedError } from "../../http/errors.js";
import { numberBridge } from "../bridge-services.js";
import { bridgeRequest } from "../control-plane-bridge.js";
import { defineOperation, type Operation, type OperationContext } from "../types.js";

const id = z.uuid();
const purchaseStatus = z.object({
  action: z.literal("purchase"),
  operationId: id,
  state: z.string(),
  errorCode: z.string().nullable(),
  propertyId: id,
  phoneNumber: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const removalStatus = z.object({
  action: z.literal("removal"),
  operationId: id,
  state: z.string(),
  parkedFrom: z.string().nullable(),
  effectStep: z.string().nullable(),
  errorCode: z.string().nullable(),
  attempts: z.number().int(),
  phoneNumber: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const status = z.discriminatedUnion("action", [purchaseStatus, removalStatus]);
const errors = [400, 401, 403, 404, 409, 429, 501, 503] as const;

async function send(ctx: OperationContext, method: "GET" | "POST", suffix: string, body?: unknown) {
  if (ctx.actor.propertyIds !== null)
    throw new OperationNotAppliedError(
      403,
      "forbidden",
      "Number management requires workspace-wide access",
    );
  if (suffix.endsWith("/confirm") && !/^[\x21-\x7e]{1,128}$/.test(ctx.idempotencyKey ?? ""))
    throw new OperationNotAppliedError(
      400,
      "invalid_idempotency_key",
      "A valid Idempotency-Key is required",
    );
  return bridgeRequest(ctx.config, ctx.actor, {
    bridge: numberBridge,
    method,
    suffix,
    body,
    ...(ctx.idempotencyKey ? { idempotencyKey: ctx.idempotencyKey } : {}),
    requestId: ctx.requestId ?? crypto.randomUUID(),
  });
}

export const numberOperations: Operation[] = [
  defineOperation({
    id: "numbers.list",
    propertyScope: "refused",
    bridge: numberBridge,
    summary: "List workspace phone numbers.",
    risk: "read",
    transactional: false,
    http: { method: "get", path: "/numbers", tags: ["numbers"], errors },
    output: z.object({
      numbers: z.array(
        z.object({
          id,
          phoneNumber: z.string(),
          status: z.string(),
          propertyId: id.nullable(),
          removable: z.boolean(),
          removalReason: z
            .enum([
              "protected",
              "locked",
              "last_number",
              "no_removal_permission",
              "not_bought_by_key",
              "not_active",
            ])
            .nullable(),
        }),
      ),
    }),
    handler: async (ctx) => send(ctx, "GET", ""),
  }),
  defineOperation({
    id: "numbers.quote-purchase",
    propertyScope: "refused",
    strictInput: true,
    bridge: numberBridge,
    summary: "Quote a number purchase. Read its price and expiration before confirming.",
    risk: "write",
    notIdempotent: "creates-nothing",
    scope: "read",
    transactional: false,
    http: {
      method: "post",
      path: "/numbers/purchase/quote",
      tags: ["numbers"],
      body: z.strictObject({
        propertyId: id,
        areaCode: z
          .string()
          .regex(/^\d{3}$/)
          .nullable()
          .optional(),
      }),
      errors,
    },
    output: z.object({
      operationId: id,
      expiresAt: z.string(),
      amountToday: z.number().int(),
      monthlyTotal: z.number().int(),
      perNumber: z.number().int(),
      currency: z.string(),
      chargeToday: z.enum(["prorated", "next_renewal"]),
      currentNumbers: z.number().int().nonnegative(),
      resultingNumbers: z.number().int().nonnegative(),
    }),
    handler: async (ctx, input) => send(ctx, "POST", "/purchase/quote", input),
  }),
  defineOperation({
    id: "numbers.confirm-purchase",
    propertyScope: "refused",
    strictInput: true,
    bridge: numberBridge,
    idempotencyKey: "required",
    summary: "Confirm a purchase quote using an idempotency key, then poll the operation.",
    risk: "write",
    scope: "read",
    transactional: false,
    externalIdempotency: true,
    http: {
      method: "post",
      path: "/numbers/purchase/confirm",
      tags: ["numbers"],
      body: z.strictObject({ operationId: id }),
      errors,
    },
    output: purchaseStatus,
    handler: async (ctx, input) => send(ctx, "POST", "/purchase/confirm", input),
  }),
  defineOperation({
    id: "numbers.quote-removal",
    propertyScope: "refused",
    strictInput: true,
    bridge: numberBridge,
    summary: "Quote a number removal. Read its consequences and expiration before confirming.",
    risk: "write",
    notIdempotent: "creates-nothing",
    scope: "read",
    transactional: false,
    http: {
      method: "post",
      path: "/numbers/removal/quote",
      tags: ["numbers"],
      body: z.strictObject({ resourceId: id }),
      errors,
    },
    output: z.object({
      operationId: id,
      expiresAt: z.string(),
      phoneNumber: z.string(),
      effective: z.literal("now"),
      refund: z.literal(false),
      recoverable: z.literal(false),
      monthlyTotal: z.number().int(),
      currency: z.string(),
      message: z.string(),
      currentNumbers: z.number().int().nonnegative(),
      resultingNumbers: z.number().int().nonnegative(),
    }),
    handler: async (ctx, input) => send(ctx, "POST", "/removal/quote", input),
  }),
  defineOperation({
    id: "numbers.confirm-removal",
    propertyScope: "refused",
    strictInput: true,
    bridge: numberBridge,
    idempotencyKey: "required",
    summary: "Confirm a removal quote using an idempotency key, then poll the operation.",
    risk: "write",
    scope: "read",
    transactional: false,
    externalIdempotency: true,
    http: {
      method: "post",
      path: "/numbers/removal/confirm",
      tags: ["numbers"],
      body: z.strictObject({ operationId: id }),
      errors,
    },
    output: removalStatus,
    handler: async (ctx, input) => send(ctx, "POST", "/removal/confirm", input),
  }),
  defineOperation({
    id: "numbers.get-operation",
    propertyScope: "refused",
    bridge: numberBridge,
    summary: "Read a number operation's current state; pending or manual review is not success.",
    risk: "read",
    transactional: false,
    http: {
      method: "get",
      path: "/numbers/operations/{id}",
      tags: ["numbers"],
      params: z.object({ id }),
      errors,
    },
    output: z.object({ operation: status }),
    handler: async (ctx, input) => send(ctx, "GET", `/operations/${input.id}`),
  }),
  defineOperation({
    id: "numbers.list-operations",
    propertyScope: "refused",
    bridge: numberBridge,
    summary: "List recent number purchase and removal operations.",
    risk: "read",
    transactional: false,
    http: { method: "get", path: "/numbers/operations", tags: ["numbers"], errors },
    output: z.object({ operations: z.array(status) }),
    handler: async (ctx) => send(ctx, "GET", "/operations"),
  }),
];
