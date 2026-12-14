import { and, eq, inArray } from "drizzle-orm";
import {
  documents,
  notificationContacts,
  notificationDeliveries,
  properties,
  residents,
  units,
} from "../db/schema.js";
import { forbidden } from "../http/errors.js";
import {
  enforceRelatedPropertyScope,
  enforceRelatedScopedReplay,
} from "./related-property-scope.js";
import type { Operation, OperationContext } from "./types.js";

const NOT_AUTHORIZED = "API key is not authorized for this property";

const REFUSALS: Readonly<Record<string, string>> = {
  "resident.create": "An organization-wide key or console session is required",
  "resident-import.rows": "An organization-wide key or console session is required",
  "resident.delete": "An organization-wide key is required to delete a resident",
  "property.delete": "An organization-wide key is required to delete a property",
};

export async function enforcePropertyScope(
  ctx: OperationContext,
  op: Pick<Operation, "id" | "propertyScope">,
  input: unknown,
): Promise<void> {
  if (ctx.actor.propertyIds === null) return;
  switch (op.propertyScope) {
    case "handler":
    case "control-plane":
      return;
    case "refused":
      throw forbidden(REFUSALS[op.id] ?? NOT_AUTHORIZED);
    case "gate":
      return enforceGate(ctx, op.id, input);
    case "related-gate":
      return enforceRelatedPropertyScope(ctx, op.id, input);
    default:
      throw forbidden(NOT_AUTHORIZED);
  }
}

async function enforceGate(
  ctx: OperationContext,
  operation: string,
  input: unknown,
): Promise<void> {
  const allowed = ctx.actor.propertyIds;
  if (allowed === null) return;
  const data = input as Record<string, unknown>;
  const deny = () => {
    throw forbidden(NOT_AUTHORIZED);
  };
  const property = (id: unknown) => {
    if (typeof id !== "string" || !allowed.includes(id)) deny();
  };
  const unit = async (id: unknown) => {
    if (typeof id !== "string") return deny();
    const rows = await ctx.db
      .select({ id: units.id })
      .from(units)
      .innerJoin(properties, eq(properties.id, units.propertyId))
      .where(
        and(
          eq(units.id, id),
          eq(properties.orgId, ctx.actor.orgId),
          inArray(properties.id, [...allowed]),
        ),
      );
    if (!rows.length) deny();
  };
  const resident = async (id: unknown) => {
    if (typeof id !== "string") return deny();
    const rows = await ctx.db
      .select({ id: residents.id })
      .from(residents)
      .innerJoin(units, eq(units.id, residents.unitId))
      .innerJoin(properties, eq(properties.id, units.propertyId))
      .where(
        and(
          eq(residents.id, id),
          eq(residents.orgId, ctx.actor.orgId),
          eq(properties.orgId, ctx.actor.orgId),
          inArray(properties.id, [...allowed]),
        ),
      );
    if (!rows.length) deny();
  };
  switch (operation) {
    case "property.get":
    case "property.update":
    case "unit.create":
    case "unit.list":
    case "unit.update":
      return property(data.id);
    case "resident.list":
      if (data.propertyId !== undefined) property(data.propertyId);
      if (data.unitId !== undefined) await unit(data.unitId);
      return;
    case "resident.get":
      return resident(data.id);
    case "resident.update":
      await resident(data.id);
      if (data.unitId !== undefined) await unit(data.unitId);
      return;
    case "triage.create":
      return property(data.propertyId);
    default:
      return deny();
  }
}

const PROPERTY_PATH_REPLAYS: ReadonlySet<string> = new Set([
  "listing.create",
  "listing.update",
  "listing.delete",
  "listing.replace-all",
  "property-facts.put",
  "tour.settings-put",
  "tour.feed-revoke",
  "notification-settings.put",
]);

export async function enforceScopedReplay(
  ctx: OperationContext,
  operation: string,
  input: unknown,
  body: unknown,
): Promise<void> {
  if (ctx.actor.propertyIds === null) return;
  if (PROPERTY_PATH_REPLAYS.has(operation)) {
    const propertyId = (input as Record<string, unknown> | null)?.propertyId;
    if (typeof propertyId !== "string" || !ctx.actor.propertyIds.includes(propertyId))
      throw forbidden("stored response is not available to this key");
    const [row] = await ctx.db
      .select({ id: properties.id })
      .from(properties)
      .where(and(eq(properties.id, propertyId), eq(properties.orgId, ctx.actor.orgId)));
    if (!row) throw forbidden("stored response is not available to this key");
    return;
  }
  if (await enforceRelatedScopedReplay(ctx, operation, body)) return;
  if (!body || typeof body !== "object")
    throw forbidden("stored response is not available to this key");
  const result = body as Record<string, unknown>;
  switch (operation) {
    case "notification-contact.create":
    case "notification-contact.update": {
      if (typeof result.id !== "string")
        throw forbidden("stored response is not available to this key");
      const [row] = await ctx.db
        .select({ propertyId: notificationContacts.propertyId })
        .from(notificationContacts)
        .where(
          and(
            eq(notificationContacts.id, result.id),
            eq(notificationContacts.orgId, ctx.actor.orgId),
          ),
        );
      if (
        !row?.propertyId ||
        !ctx.actor.propertyIds.includes(row.propertyId) ||
        row.propertyId !== result.propertyId
      )
        throw forbidden("stored response is not available to this key");
      return;
    }
    case "notification-contact.test": {
      if (typeof result.deliveryId !== "string")
        throw forbidden("stored response is not available to this key");
      const [row] = await ctx.db
        .select({ propertyId: notificationDeliveries.propertyId })
        .from(notificationDeliveries)
        .where(
          and(
            eq(notificationDeliveries.id, result.deliveryId),
            eq(notificationDeliveries.orgId, ctx.actor.orgId),
          ),
        );
      if (!row || !ctx.actor.propertyIds.includes(row.propertyId))
        throw forbidden("stored response is not available to this key");
      return;
    }
    case "property.update":
      return enforceGate(ctx, "property.get", { id: result.id });
    case "unit.create":
      return enforceGate(ctx, "unit.list", { id: result.propertyId });
    case "unit.update":
      if (typeof result.id !== "string")
        throw forbidden("stored response is not available to this key");
      return enforceGate(ctx, "resident.list", { unitId: result.id });
    case "resident.create":
    case "resident.update":
      await enforceGate(ctx, "resident.get", { id: result.id });
      return enforceGate(ctx, "resident.list", { unitId: result.unitId });
    case "document.visibility": {
      if (typeof result.id !== "string")
        throw forbidden("stored response is not available to this key");
      const [document] = await ctx.db
        .select({ propertyId: documents.propertyId })
        .from(documents)
        .where(and(eq(documents.orgId, ctx.actor.orgId), eq(documents.id, result.id)));
      if (!document?.propertyId || !ctx.actor.propertyIds.includes(document.propertyId))
        throw forbidden("stored response is not available to this key");
      return;
    }
    case "document.create":
    case "document.update": {
      if (
        typeof result.id !== "string" ||
        typeof result.propertyId !== "string" ||
        !ctx.actor.propertyIds.includes(result.propertyId)
      )
        throw forbidden("stored response is not available to this key");
      const [document] = await ctx.db
        .select({ propertyId: documents.propertyId })
        .from(documents)
        .where(and(eq(documents.orgId, ctx.actor.orgId), eq(documents.id, result.id)));
      if (!document?.propertyId || !ctx.actor.propertyIds.includes(document.propertyId))
        throw forbidden("stored response is not available to this key");
      return;
    }
    default:
      throw forbidden("stored response is not available to this key");
  }
}
