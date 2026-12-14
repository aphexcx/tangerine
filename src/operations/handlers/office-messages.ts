import { z } from "@hono/zod-openapi";
import { notFound } from "../../http/errors.js";
import { cursorFromQuery, pageQuery } from "../../http/pagination.js";
import { IdParam, listOf } from "../../http/schemas.js";
import { findOfficeMessage, listOfficeMessages } from "../../storage/office-messages.js";
import { defineOperation, type Operation } from "../types.js";

const OfficeMessage = z
  .object({
    id: z.uuid(),
    orgId: z.uuid(),
    propertyId: z.uuid(),
    callId: z.string().nullable(),
    conversationId: z.string().nullable(),
    lineId: z.string(),
    lineRevision: z.number().int(),
    workflowId: z.string(),
    kind: z.string(),
    callerStatedName: z.string().nullable(),
    callerStatedCallback: z.string().nullable(),
    details: z.array(
      z.object({
        label: z.string(),
        type: z.enum(["text", "phone", "date", "number"]),
        value: z.union([z.string(), z.number()]),
      }),
    ),
    body: z.string(),
    identityStatus: z.enum(["verified", "unverified"]),
    residentId: z.string().nullable(),
    unitId: z.string().nullable(),
    createdAt: z.iso.datetime(),
  })
  .openapi("OfficeMessage");

function toJson(row: NonNullable<Awaited<ReturnType<typeof findOfficeMessage>>>) {
  return OfficeMessage.parse({ ...row, createdAt: row.createdAt.toISOString() });
}

export const officeMessageOperations: Operation[] = [
  defineOperation({
    id: "office-message.list",
    propertyScope: "related-gate",
    summary: "List office messages, newest first",
    risk: "read",
    http: {
      method: "get",
      path: "/office-messages",
      tags: ["office-messages"],
      query: pageQuery.extend({ propertyId: z.uuid().optional() }),
      errors: [400, 401, 403, 422],
    },
    output: listOf(OfficeMessage, "OfficeMessageList"),
    handler: async (ctx, input) => {
      const result = await listOfficeMessages(ctx.db, ctx.actor.orgId, {
        limit: input.limit,
        cursor: cursorFromQuery(input.cursor),
        propertyId: input.propertyId,
        propertyIds: ctx.actor.propertyIds,
      });
      return { items: result.items.map(toJson), nextCursor: result.nextCursor };
    },
  }),
  defineOperation({
    id: "office-message.get",
    propertyScope: "handler",
    summary: "Read one office message",
    risk: "read",
    http: {
      method: "get",
      path: "/office-messages/{id}",
      tags: ["office-messages"],
      params: IdParam,
      errors: [401, 404, 422],
    },
    output: OfficeMessage,
    handler: async (ctx, input) => {
      const row = await findOfficeMessage(ctx.db, ctx.actor.orgId, input.id, ctx.actor.propertyIds);
      if (!row) throw notFound("office message");
      return toJson(row);
    },
  }),
];
