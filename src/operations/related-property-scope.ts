import { and, eq, inArray } from "drizzle-orm";
import { calls, leads, properties, residents, tours, units, workOrders } from "../db/schema.js";
import { forbidden } from "../http/errors.js";
import type { OperationContext } from "./types.js";

export async function enforceRelatedPropertyScope(
  ctx: OperationContext,
  operation: string,
  input: unknown,
): Promise<void> {
  const allowed = ctx.actor.propertyIds;
  if (allowed === null) return;
  const data = input as Record<string, unknown>;
  const deny = () => {
    throw forbidden("API key is not authorized for this property");
  };
  const property = (id: unknown) => {
    if (typeof id !== "string" || !allowed.includes(id)) deny();
  };
  switch (operation) {
    case "call.list":
    case "office-message.list":
    case "work-order.list":
      if (data.propertyId !== undefined) property(data.propertyId);
      return;
    case "work-order.create": {
      property(data.propertyId);
      if (data.residentId != null) {
        if (typeof data.residentId !== "string") return deny();
        const rows = await ctx.db
          .select({ id: residents.id })
          .from(residents)
          .innerJoin(units, eq(units.id, residents.unitId))
          .innerJoin(properties, eq(properties.id, units.propertyId))
          .where(
            and(
              eq(residents.id, data.residentId),
              eq(residents.orgId, ctx.actor.orgId),
              eq(properties.orgId, ctx.actor.orgId),
              inArray(properties.id, [...allowed]),
            ),
          );
        if (!rows.length) deny();
      }
      return;
    }
    case "call.get":
    case "call.review": {
      if (typeof data.id !== "string") return deny();
      const rows = await ctx.db
        .select({ id: calls.id })
        .from(calls)
        .where(
          and(
            eq(calls.id, data.id),
            eq(calls.orgId, ctx.actor.orgId),
            inArray(calls.propertyId, [...allowed]),
          ),
        );
      if (!rows.length) deny();
      return;
    }
    case "work-order.get":
    case "work-order.update":
    case "work-order-note.list":
    case "work-order-note.create": {
      if (typeof data.id !== "string") return deny();
      const rows = await ctx.db
        .select({ id: workOrders.id })
        .from(workOrders)
        .where(
          and(
            eq(workOrders.id, data.id),
            eq(workOrders.orgId, ctx.actor.orgId),
            inArray(workOrders.propertyId, [...allowed]),
          ),
        );
      if (!rows.length) deny();
      return;
    }
    default:
      return deny();
  }
}

export async function enforceRelatedScopedReplay(
  ctx: OperationContext,
  operation: string,
  body: unknown,
): Promise<boolean> {
  if (!body || typeof body !== "object") return false;
  const data = body as Record<string, unknown>;
  switch (operation) {
    case "tour.create":
    case "tour.update":
    case "tour.cancel": {
      if (typeof data.id !== "string")
        throw forbidden("stored response is not available to this key");
      const [row] = await ctx.db
        .select({ id: tours.id })
        .from(tours)
        .where(
          and(
            eq(tours.id, data.id),
            eq(tours.orgId, ctx.actor.orgId),
            inArray(tours.propertyId, [...(ctx.actor.propertyIds ?? [])]),
          ),
        );
      if (!row) throw forbidden("stored response is not available to this key");
      return true;
    }
    case "lead.create":
    case "lead.update":
    case "lead.add-note": {
      const id = operation === "lead.add-note" ? data.leadId : data.id;
      if (typeof id !== "string") throw forbidden("stored response is not available to this key");
      const rows = await ctx.db
        .select({ id: leads.id })
        .from(leads)
        .where(
          and(
            eq(leads.id, id),
            eq(leads.orgId, ctx.actor.orgId),
            inArray(leads.propertyId, [...(ctx.actor.propertyIds ?? [])]),
          ),
        );
      if (!rows.length) throw forbidden("stored response is not available to this key");
      return true;
    }
    case "call.review":
      await enforceRelatedPropertyScope(ctx, "call.get", { id: data.id });
      if (
        typeof data.propertyId !== "string" ||
        !ctx.actor.propertyIds?.includes(data.propertyId) ||
        data.unitId != null ||
        data.residentId != null ||
        data.recognizedResidentId != null ||
        data.pmsIdentityStamp != null
      ) {
        throw forbidden("stored response is not available to this key");
      }
      return true;
    case "work-order.create":
    case "work-order.update":
      await enforceRelatedPropertyScope(ctx, "work-order.get", { id: data.id });
      if (
        typeof data.propertyId !== "string" ||
        !ctx.actor.propertyIds?.includes(data.propertyId) ||
        [data.unitId, data.residentId, data.callId, data.triageId].some((id) => id != null)
      ) {
        throw forbidden("stored response is not available to this key");
      }
      return true;
    case "work-order-note.create":
      if (data.callId != null) throw forbidden("stored response is not available to this key");
      await enforceRelatedPropertyScope(ctx, "work-order.get", { id: data.workOrderId });
      return true;
    default:
      return false;
  }
}
