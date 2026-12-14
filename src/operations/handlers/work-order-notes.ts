import { z } from "@hono/zod-openapi";
import { notFound } from "../../http/errors.js";
import { pageQuery } from "../../http/pagination.js";
import { IdParam, listOf } from "../../http/schemas.js";
import { workOrderToJson } from "../../storage/serialize.js";
import { createWorkOrderNote, listWorkOrderNotes } from "../../storage/work-order-notes.js";
import { findWorkOrder } from "../../storage/work-orders.js";
import { enqueueWebhookEvent } from "../../webhooks/enqueue.js";
import { defineOperation, type Operation } from "../types.js";

const Note = z
  .object({
    id: z.uuid(),
    workOrderId: z.uuid(),
    callId: z.uuid().nullable(),
    body: z.string(),
    createdAt: z.iso.datetime(),
  })
  .openapi("WorkOrderNote");
const CreateNote = z.object({ body: z.string().trim().min(1).max(10000) }).strict();
const NoteList = listOf(Note, "WorkOrderNoteList");

function serializeNote(row: {
  id: string;
  workOrderId: string;
  callId: string | null;
  body: string;
  createdAt: Date;
}) {
  return {
    id: row.id,
    workOrderId: row.workOrderId,
    callId: row.callId,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
  };
}

export const workOrderNoteOperations: Operation[] = [
  defineOperation({
    id: "work-order-note.list",
    propertyScope: "related-gate",
    summary: "List work order notes, newest first",
    risk: "read",
    http: {
      method: "get",
      path: "/work-orders/{id}/notes",
      tags: ["work-orders"],
      params: IdParam,
      query: pageQuery,
      description: "Work order notes, newest first",
      errors: [400, 401, 404, 422],
    },
    output: NoteList,
    handler: async (ctx, input) => {
      if (!(await findWorkOrder(ctx.db, ctx.actor.orgId, input.id))) throw notFound("work order");
      const result = await listWorkOrderNotes(
        ctx.db,
        ctx.actor.orgId,
        input.id,
        input,
        ctx.actor.propertyIds,
      );
      return { ...result, items: result.items.map(serializeNote) };
    },
  }),
  defineOperation({
    id: "work-order-note.create",
    propertyScope: "related-gate",
    summary: "Add an operator note to a work order",
    risk: "write",
    redact: ["body"],
    http: {
      method: "post",
      path: "/work-orders/{id}/notes",
      tags: ["work-orders"],
      params: IdParam,
      body: CreateNote,
      status: 201,
      description: "Operator note created; emits work_order.note_added",
      errors: [401, 404, 422],
    },
    output: Note,
    handler: async (ctx, input) => {
      const order = await findWorkOrder(ctx.db, ctx.actor.orgId, input.id);
      if (!order) throw notFound("work order");
      const note = serializeNote(
        await createWorkOrderNote(ctx.db, ctx.actor.orgId, input.id, input.body),
      );
      await enqueueWebhookEvent(
        ctx.db,
        ctx.actor.orgId,
        "work_order.note_added",
        {
          workOrder: workOrderToJson(order),
          note,
        },
        { origin: "api", operationId: "work-order-note.create" },
      );
      return note;
    },
  }),
];
