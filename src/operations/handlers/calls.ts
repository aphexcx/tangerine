import { transition } from "../../calls/call-review-lifecycle.js";
import { ApiError, conflict, notFound } from "../../http/errors.js";
import { cursorFromQuery, pageQuery } from "../../http/pagination.js";
import {
  CallDetailSchema,
  CallListItemSchema,
  CallListQuery,
  CallSchema,
  IdParam,
  listOf,
  UpdateCallReview,
} from "../../http/schemas.js";
import { findCall, getCallDetail, listCalls, updateCallReview } from "../../storage/calls.js";
import { callToJson, callTurnToJson, triageToJson } from "../../storage/serialize.js";
import { scopedWorkOrderToJson } from "../scoped-work-order.js";
import { defineOperation, type Operation } from "../types.js";

const CallList = listOf(CallListItemSchema, "CallList");

function scopedCallToJson(
  row: Parameters<typeof callToJson>[0],
  propertyIds: readonly string[] | null,
) {
  const result = callToJson(row);
  return propertyIds === null
    ? result
    : CallSchema.parse({ ...result, residentId: null, unitId: null });
}

export const callOperations: Operation[] = [
  defineOperation({
    id: "call.list",
    propertyScope: "related-gate",
    summary: "List conversations, newest first",
    risk: "read",
    http: {
      method: "get",
      path: "/calls",
      tags: ["calls"],
      query: pageQuery.extend(CallListQuery.shape),
      description: "Calls, newest first",
      errors: [400, 401, 422],
    },
    output: CallList,
    handler: async (ctx, input) => {
      const { items, nextCursor } = await listCalls(ctx.db, ctx.actor.orgId, {
        limit: input.limit,
        cursor: cursorFromQuery(input.cursor),
        propertyId: input.propertyId,
        propertyIds: ctx.actor.propertyIds,
        channel: input.channel,
        status: input.status,
        triageStatus: input.triageStatus,
        reviewState: input.reviewState,
      });
      return {
        items: items.map((item) => ({
          ...scopedCallToJson(item, ctx.actor.propertyIds),
          severity: item.severity,
        })),
        nextCursor,
      };
    },
  }),

  defineOperation({
    id: "call.review",
    propertyScope: "related-gate",
    summary: "Set a call's review state",
    risk: "write",
    http: {
      method: "patch",
      path: "/calls/{id}/review",
      tags: ["calls"],
      params: IdParam,
      body: UpdateCallReview,
      description: "Set the explicit human review state",
      errors: [401, 404, 422],
    },
    validate: UpdateCallReview,
    output: CallSchema,
    handler: async (ctx, input) => {
      const current = await findCall(ctx.db, ctx.actor.orgId, input.id);
      if (!current) throw notFound("call");
      const event = input.reviewState === "reviewed" ? "markReviewed" : "markUnreviewed";
      const result = transition(current.reviewState, event);
      if (!result.ok)
        throw new ApiError(409, result.reason.code, result.reason.message, result.reason);
      if (result.to === current.reviewState)
        return scopedCallToJson(current, ctx.actor.propertyIds);
      const row = await updateCallReview(
        ctx.db,
        ctx.actor.orgId,
        input.id,
        current.reviewState,
        result.to,
      );
      if (!row) throw conflict("call review state changed concurrently");
      ctx.callReviewTransition.current = {
        id: row.id,
        from: current.reviewState,
        event,
        to: result.to,
      };
      return scopedCallToJson(row, ctx.actor.propertyIds);
    },
  }),

  defineOperation({
    id: "call.get",
    propertyScope: "related-gate",
    summary: "Read one call with its transcript, triages and work orders",
    risk: "read",
    http: {
      method: "get",
      path: "/calls/{id}",
      tags: ["calls"],
      params: IdParam,
      description: "The call with its transcript, triages and work orders",
      errors: [401, 404, 422],
    },
    output: CallDetailSchema,
    handler: async (ctx, input) => {
      const detail = await getCallDetail(ctx.db, ctx.actor.orgId, input.id, ctx.actor.propertyIds);
      if (!detail) throw notFound("call");
      return {
        call: scopedCallToJson(detail.call, ctx.actor.propertyIds),
        turns: detail.turns.map(callTurnToJson),
        triages: detail.triages.map(triageToJson),
        workOrders: detail.workOrders.map((row) =>
          scopedWorkOrderToJson(row, ctx.actor.propertyIds),
        ),
        workflowSwitches: detail.workflowSwitches.map(({ id: _id, callId: _callId, ...row }) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
        })),
        modelRequests: detail.modelRequests.map(
          ({ id: _id, callId: _callId, createdAt: _createdAt, ...row }) => ({
            ...row,
            startedAt: row.startedAt.toISOString(),
          }),
        ),
      };
    },
  }),
];
