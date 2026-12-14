import { z } from "@hono/zod-openapi";
import { OperationNotAppliedError } from "../../http/errors.js";
import { buildInfo } from "../../version.js";
import { reportBridge } from "../bridge-services.js";
import { bridgeRequest } from "../control-plane-bridge.js";
import { defineOperation, type Operation } from "../types.js";

const text = (max: number) => z.string().trim().min(1).max(max);
const reportInput = z.strictObject({
  summary: text(200).refine((value) => !/[\r\n]/.test(value)),
  description: text(4000),
  operation: text(200),
  requestIds: z.array(text(128)).max(20),
  expected: text(2000),
  actual: text(2000),
  severity: z.enum(["blocking", "degraded", "question"]),
  contactEmail: z.email().max(254).optional(),
});
const number = z.string().regex(/^R-[A-Z2-9]{12}$/);
const status = z.enum(["received", "investigating", "resolved", "closed"]);
const secretPattern =
  /(?:\b(?:tg_live_|ml_live_|sk_live_|sk_test_)[A-Za-z0-9_-]+|\b(?:bearer|basic)\s+[A-Za-z0-9._~+/-]+=*)/i;

export const reportOperations: Operation[] = [
  defineOperation({
    id: "reports.create",
    propertyScope: "control-plane",
    anyKey: true,
    bridge: reportBridge,
    idempotencyKey: "optional",
    strictInput: true,
    summary:
      "Report an error or surprising behavior you cannot resolve to engineering. Include request IDs, omit personal data and secrets, and continue helping the user while engineering investigates.",
    risk: "write",
    scope: "read",
    transactional: false,
    externalIdempotency: true,
    redact: [
      "summary",
      "description",
      "operation",
      "requestIds",
      "expected",
      "actual",
      "severity",
      "contactEmail",
    ],
    http: {
      method: "post",
      path: "/reports",
      tags: ["reports"],
      body: reportInput,
      errors: [400, 401, 403, 409, 422, 429, 501, 503],
    },
    output: z.object({
      number,
      status: z.literal("received"),
      message: z.string().min(1).max(500),
    }),
    handler: async (ctx, input) => {
      if (ctx.idempotencyKey !== undefined && !/^[\x21-\x7e]{1,128}$/.test(ctx.idempotencyKey))
        throw new OperationNotAppliedError(
          400,
          "invalid_idempotency_key",
          "Invalid Idempotency-Key",
        );
      if (
        [
          input.summary,
          input.description,
          input.operation,
          ...input.requestIds,
          input.expected,
          input.actual,
          input.contactEmail ?? "",
        ].some((value) => secretPattern.test(value))
      )
        throw new OperationNotAppliedError(
          422,
          "validation_error",
          "Remove API keys and bearer tokens from the report",
        );
      const build = buildInfo(ctx.config);
      return bridgeRequest(ctx.config, ctx.actor, {
        bridge: reportBridge,
        method: "POST",
        suffix: "",
        body: {
          ...input,
          context: {
            cellVersion: build.version.slice(0, 128),
            cellRevision: build.commit.slice(0, 128),
            reportedAt: new Date().toISOString(),
          },
        },
        ...(ctx.idempotencyKey ? { idempotencyKey: ctx.idempotencyKey } : {}),
        requestId: ctx.requestId ?? crypto.randomUUID(),
      });
    },
  }),
  defineOperation({
    id: "reports.get",
    propertyScope: "control-plane",
    anyKey: true,
    bridge: reportBridge,
    summary: "Read an engineering report's status and public reply by its report number.",
    risk: "read",
    transactional: false,
    http: {
      method: "get",
      path: "/reports/{number}",
      tags: ["reports"],
      params: z.object({ number }),
      errors: [401, 403, 404, 429, 501, 503],
    },
    output: z.object({ number, status, publicReply: z.string().max(4000).nullable() }),
    handler: async (ctx, input) =>
      bridgeRequest(ctx.config, ctx.actor, {
        bridge: reportBridge,
        method: "GET",
        suffix: `/${input.number}`,
        requestId: ctx.requestId ?? crypto.randomUUID(),
      }),
  }),
];
