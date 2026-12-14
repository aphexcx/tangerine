import { conflict, notFound } from "../../http/errors.js";
import { pageQuery } from "../../http/pagination.js";
import {
  CreateWorkOrder,
  IdParam,
  invalidReference,
  listOf,
  UpdateWorkOrder,
  WorkOrderApiSchema,
  WorkOrderListQuery,
} from "../../http/schemas.js";
import { findOrgProperty } from "../../storage/properties.js";
import {
  assertResidentInOrg,
  assertUnitInProperty,
  createWorkOrder,
  findWorkOrder,
  listWorkOrders,
  updateWorkOrder,
} from "../../storage/work-orders.js";
import { enqueueWorkOrderUpdated } from "../../webhooks/enqueue.js";
import { eventForStatus, transition } from "../../work-orders/work-order-lifecycle.js";
import { scopedWorkOrderToJson } from "../scoped-work-order.js";
import { defineOperation, type Operation } from "../types.js";

const WorkOrderList = listOf(WorkOrderApiSchema, "WorkOrderList");

export const workOrderOperations: Operation[] = [
  defineOperation({
    id: "work-order.create",
    propertyScope: "related-gate",
    summary: "Create a work order",
    risk: "write",
    http: {
      method: "post",
      path: "/work-orders",
      tags: ["work-orders"],
      body: CreateWorkOrder,
      status: 201,
      description: "Work order created; emits work_order.created",
      errors: [401, 422],
    },
    output: WorkOrderApiSchema,
    handler: async (ctx, input) => {
      const property = await findOrgProperty(ctx.db, ctx.actor.orgId, input.propertyId);
      if (!property)
        throw invalidReference("propertyId", "property not found in this organization");
      if (input.unitId) await assertUnitInProperty(ctx.db, input.propertyId, input.unitId);
      if (input.residentId) await assertResidentInOrg(ctx.db, ctx.actor.orgId, input.residentId);
      const row = await createWorkOrder(ctx.db, ctx.actor.orgId, input);
      ctx.log.info(
        {
          orgId: ctx.actor.orgId,
          workOrderId: row.id,
          propertyId: row.propertyId,
          priority: row.priority,
        },
        "work order created",
      );
      return scopedWorkOrderToJson(row, ctx.actor.propertyIds);
    },
  }),

  defineOperation({
    id: "work-order.list",
    propertyScope: "related-gate",
    summary: "List work orders",
    risk: "read",
    http: {
      method: "get",
      path: "/work-orders",
      tags: ["work-orders"],
      query: pageQuery.extend(WorkOrderListQuery.shape),
      description:
        "Work orders, newest first by default or grouped by emergency priority and open status",
      errors: [400, 401, 422],
    },
    output: WorkOrderList,
    handler: async (ctx, input) => {
      const { items, nextCursor } = await listWorkOrders(ctx.db, ctx.actor.orgId, {
        limit: input.limit,
        cursor: input.cursor,
        sort: input.sort,
        propertyId: input.propertyId,
        propertyIds: ctx.actor.propertyIds,
        status: input.status,
        priority: input.priority,
      });
      return {
        items: items.map((row) => scopedWorkOrderToJson(row, ctx.actor.propertyIds)),
        nextCursor,
      };
    },
  }),

  defineOperation({
    id: "work-order.get",
    propertyScope: "related-gate",
    summary: "Read one work order",
    risk: "read",
    http: {
      method: "get",
      path: "/work-orders/{id}",
      tags: ["work-orders"],
      params: IdParam,
      description: "The work order",
      errors: [401, 404, 422],
    },
    output: WorkOrderApiSchema,
    handler: async (ctx, input) => {
      const row = await findWorkOrder(ctx.db, ctx.actor.orgId, input.id);
      if (!row) throw notFound("work order");
      return scopedWorkOrderToJson(row, ctx.actor.propertyIds);
    },
  }),

  defineOperation({
    id: "work-order.update",
    propertyScope: "related-gate",
    summary: "Update a work order",
    risk: "write",
    http: {
      method: "patch",
      path: "/work-orders/{id}",
      tags: ["work-orders"],
      params: IdParam,
      body: UpdateWorkOrder,
      description: "The updated work order",
      errors: [401, 404, 409, 422],
    },
    validate: UpdateWorkOrder,
    output: WorkOrderApiSchema,
    handler: async (ctx, input) => {
      const { id, ...body } = input;
      const current = await findWorkOrder(ctx.db, ctx.actor.orgId, id);
      if (!current) throw notFound("work order");
      const event = body.status === undefined ? undefined : eventForStatus(body.status);
      if (event) {
        const decision = transition(current.status, event);
        if (!decision.ok) throw conflict(decision.reason.message);
        body.status = decision.to;
      }
      const row = await updateWorkOrder(
        ctx.db,
        ctx.actor.orgId,
        id,
        body,
        event ? current.status : undefined,
      );
      if (!row) throw conflict("work order status changed concurrently");
      const statusChanged = body.status !== undefined && body.status !== current.status;
      if (event)
        ctx.workOrderTransitions.push({
          id,
          from: current.status,
          event,
          to: row.status,
          actor: ctx.actor.keyId ?? "operator",
        });
      if (statusChanged) {
        await enqueueWorkOrderUpdated(ctx.db, row, ["status"], {
          operationId: "work-order.update",
        });
      }
      ctx.log.info(
        { orgId: ctx.actor.orgId, workOrderId: id, fields: Object.keys(body) },
        "work order updated",
      );
      return scopedWorkOrderToJson(row, ctx.actor.propertyIds);
    },
  }),
];
