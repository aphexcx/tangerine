import { z } from "@hono/zod-openapi";
import { and, eq } from "drizzle-orm";
import { isUniqueViolation } from "../../db/errors.js";
import { units } from "../../db/schema.js";
import { conflict, notFound } from "../../http/errors.js";
import { cursorFromQuery, pageQuery } from "../../http/pagination.js";
import {
  CreateProperty,
  CreateResident,
  CreateUnit,
  IdParam,
  invalidReference,
  listOf,
  PropertySchema,
  ResidentListQuery,
  ResidentSchema,
  UnitSchema,
  UpdateProperty,
  UpdateResident,
} from "../../http/schemas.js";
import {
  createProperty,
  deleteProperty,
  findOrgProperty,
  listProperties,
  propertyCascadeCounts,
  setPropertyPhone,
  updateProperty,
} from "../../storage/properties.js";
import {
  createResident,
  deleteResident,
  getResident,
  listResidents,
  updateResident,
} from "../../storage/residents.js";
import { propertyToJson, residentToJson, unitToJson } from "../../storage/serialize.js";
import { createUnit, listUnits, unitBelongsToOrg } from "../../storage/units.js";
import { defineOperation, type Operation, type OperationContext } from "../types.js";

const PropertyList = listOf(PropertySchema, "PropertyList");
const ResidentList = listOf(ResidentSchema, "ResidentList");
const UnitList = z.object({ items: z.array(UnitSchema) }).openapi("UnitList");

const phone = z.string().regex(/^\+[1-9]\d{6,14}$/, "must be E.164, e.g. +15551234567");

export const portfolioOperations: Operation[] = [
  defineOperation({
    id: "property.create",
    propertyScope: "refused",
    summary: "Create a property",
    risk: "write",
    http: {
      method: "post",
      path: "/properties",
      tags: ["properties"],
      body: CreateProperty,
      status: 201,
      description:
        "Property created. `phoneNumber` is bound by the operator afterwards, not by this call.",
      errors: [401, 422],
    },
    output: PropertySchema,
    handler: async (ctx, input) => {
      const row = await createProperty(ctx.db, ctx.actor.orgId, input);
      ctx.log.info({ orgId: ctx.actor.orgId, propertyId: row.id }, "property created");
      return propertyToJson(row);
    },
  }),

  defineOperation({
    id: "property.list",
    propertyScope: "handler",
    summary: "List properties, newest first",
    risk: "read",
    http: {
      method: "get",
      path: "/properties",
      tags: ["properties"],
      query: pageQuery,
      description: "Properties, newest first",
      errors: [400, 401, 422],
    },
    output: PropertyList,
    handler: async (ctx, input) => {
      const { items, nextCursor } = await listProperties(ctx.db, ctx.actor.orgId, {
        limit: input.limit,
        cursor: cursorFromQuery(input.cursor),
        propertyIds: ctx.actor.propertyIds,
      });
      return { items: items.map(propertyToJson), nextCursor };
    },
  }),

  defineOperation({
    id: "property.get",
    propertyScope: "gate",
    summary: "Read one property",
    risk: "read",
    http: {
      method: "get",
      path: "/properties/{id}",
      tags: ["properties"],
      params: IdParam,
      description: "The property",
      errors: [401, 404, 422],
    },
    output: PropertySchema,
    handler: async (ctx, input) => {
      const row = await findOrgProperty(ctx.db, ctx.actor.orgId, input.id);
      if (!row) throw notFound("property");
      return propertyToJson(row);
    },
  }),

  defineOperation({
    id: "property.update",
    propertyScope: "gate",
    summary: "Update a property",
    risk: "write",
    http: {
      method: "patch",
      path: "/properties/{id}",
      tags: ["properties"],
      params: IdParam,
      body: UpdateProperty,
      description: "The updated property",
      errors: [401, 404, 422],
    },
    output: PropertySchema,
    validate: UpdateProperty,
    handler: async (ctx, input) => {
      const { id, ...body } = input;
      const row = await updateProperty(ctx.db, ctx.actor.orgId, id, body);
      if (!row) throw notFound("property");
      ctx.log.info(
        { orgId: ctx.actor.orgId, propertyId: id, fields: Object.keys(body) },
        "property updated",
      );
      return propertyToJson(row);
    },
  }),

  defineOperation({
    id: "property.delete",
    propertyScope: "refused",
    summary: "Delete a property and everything under it",
    risk: "destructive",
    http: {
      method: "delete",
      path: "/properties/{id}",
      tags: ["properties"],
      params: IdParam,
      status: 204,
      empty: true,
      description: "Deleted; units, calls, documents and work orders cascade",
      errors: [401, 404, 422],
    },
    handler: async (ctx, input) => {
      const deleted = await deleteProperty(ctx.db, ctx.actor.orgId, input.id);
      if (!deleted) throw notFound("property");
      ctx.log.info({ orgId: ctx.actor.orgId, propertyId: input.id }, "property deleted");
      return null;
    },
    plan: async (ctx, input) => {
      const property = await findOrgProperty(ctx.db, ctx.actor.orgId, input.id);
      if (!property) throw notFound("property");
      return {
        property: { id: property.id, name: property.name },
        cascade: await propertyCascadeCounts(ctx.db, input.id),
      };
    },
  }),

  defineOperation({
    id: "property.set-phone",
    propertyScope: "refused",
    summary: "Bind or clear the number that rings a property",
    risk: "routing",
    localOnly: true,
    cli: ["property", "set-phone"],
    flags: z.object({
      org: z.uuid().optional(),
      property: z.uuid(),
      phone: z.union([z.literal("none"), phone]),
    }),
    output: z.object({ propertyId: z.uuid(), orgId: z.uuid(), phoneNumber: z.string().nullable() }),
    handler: async (ctx, input) => {
      const row = await setPropertyPhone(
        ctx.db,
        ctx.actor.orgId,
        input.property,
        input.phone === "none" ? null : input.phone,
      );
      if (!row) throw notFound("property");
      return { propertyId: row.id, orgId: row.orgId, phoneNumber: row.phoneNumber };
    },
    plan: async (ctx, input) => {
      const property = await findOrgProperty(ctx.db, ctx.actor.orgId, input.property);
      if (!property) throw notFound("property");
      return {
        property: { id: property.id },
        from: property.phoneNumber,
        to: input.phone === "none" ? null : input.phone,
      };
    },
  }),

  defineOperation({
    id: "unit.create",
    propertyScope: "gate",
    summary: "Create a unit under a property",
    risk: "write",
    http: {
      method: "post",
      path: "/properties/{id}/units",
      tags: ["units"],
      params: IdParam,
      body: CreateUnit,
      status: 201,
      description: "Unit created",
      errors: [401, 404, 409, 422],
    },
    output: UnitSchema,
    handler: async (ctx, input) => {
      const property = await findOrgProperty(ctx.db, ctx.actor.orgId, input.id);
      if (!property) throw notFound("property");
      let row: Awaited<ReturnType<typeof createUnit>>;
      try {
        row = await createUnit(ctx.db, input.id, input.label);
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw conflict(`unit "${input.label}" already exists in this property`);
        }
        throw err;
      }
      ctx.log.info(
        { orgId: ctx.actor.orgId, propertyId: input.id, unitId: row.id },
        "unit created",
      );
      return unitToJson(row);
    },
  }),

  defineOperation({
    id: "unit.list",
    propertyScope: "gate",
    summary: "List a property's units",
    risk: "read",
    unpaginated: true,
    http: {
      method: "get",
      path: "/properties/{id}/units",
      tags: ["units"],
      params: IdParam,
      description: "All units of the property, by label",
      errors: [401, 404, 422],
    },
    output: UnitList,
    handler: async (ctx, input) => {
      const property = await findOrgProperty(ctx.db, ctx.actor.orgId, input.id);
      if (!property) throw notFound("property");
      const rows = await listUnits(ctx.db, input.id);
      return { items: rows.map(unitToJson) };
    },
  }),

  defineOperation({
    id: "unit.update",
    propertyScope: "gate",
    summary: "Update a unit label",
    risk: "write",
    http: {
      method: "patch",
      path: "/properties/{id}/units/{unitId}",
      tags: ["units"],
      params: IdParam.extend({ unitId: z.uuid() }),
      body: CreateUnit,
      description: "The updated unit",
      errors: [401, 404, 409, 422],
    },
    output: UnitSchema,
    handler: async (ctx, input) => {
      if (!(await findOrgProperty(ctx.db, ctx.actor.orgId, input.id))) throw notFound("property");
      try {
        const [row] = await ctx.db
          .update(units)
          .set({ label: input.label })
          .where(and(eq(units.id, input.unitId), eq(units.propertyId, input.id)))
          .returning();
        if (!row) throw notFound("unit");
        return unitToJson(row);
      } catch (err) {
        if (isUniqueViolation(err))
          throw conflict(`unit "${input.label}" already exists in this property`);
        throw err;
      }
    },
  }),

  defineOperation({
    id: "resident.create",
    propertyScope: "refused",
    summary: "Create a resident",
    risk: "write",
    http: {
      method: "post",
      path: "/residents",
      tags: ["residents"],
      body: CreateResident,
      status: 201,
      description: "Resident created",
      errors: [401, 422],
    },
    output: ResidentSchema,
    handler: async (ctx, input) => {
      if (input.unitId) await assertUnitInOrg(ctx, input.unitId);
      const row = await createResident(ctx.db, ctx.actor.orgId, input);
      ctx.log.info(
        { orgId: ctx.actor.orgId, residentId: row.id, unitId: row.unitId },
        "resident created",
      );
      return residentToJson(row);
    },
  }),

  defineOperation({
    id: "resident.list",
    propertyScope: "gate",
    summary: "List residents, filtered by unit or property",
    risk: "read",
    http: {
      method: "get",
      path: "/residents",
      tags: ["residents"],
      query: pageQuery.extend(ResidentListQuery.shape),
      description: "Residents, newest first",
      errors: [400, 401, 422],
    },
    output: ResidentList,
    handler: async (ctx, input) => {
      const { items, nextCursor } = await listResidents(ctx.db, ctx.actor.orgId, {
        limit: input.limit,
        cursor: cursorFromQuery(input.cursor),
        unitId: input.unitId,
        propertyId: input.propertyId,
        propertyIds: ctx.actor.propertyIds,
      });
      return { items: items.map(residentToJson), nextCursor };
    },
  }),

  defineOperation({
    id: "resident.get",
    propertyScope: "gate",
    summary: "Read one resident",
    risk: "read",
    http: {
      method: "get",
      path: "/residents/{id}",
      tags: ["residents"],
      params: IdParam,
      description: "The resident",
      errors: [401, 404, 422],
    },
    output: ResidentSchema,
    handler: async (ctx, input) => {
      const row = await getResident(ctx.db, ctx.actor.orgId, input.id);
      if (!row) throw notFound("resident");
      return residentToJson(row);
    },
  }),

  defineOperation({
    id: "resident.update",
    propertyScope: "gate",
    summary: "Update a resident",
    risk: "write",
    http: {
      method: "patch",
      path: "/residents/{id}",
      tags: ["residents"],
      params: IdParam,
      body: UpdateResident,
      description: "The updated resident",
      errors: [401, 404, 422],
    },
    output: ResidentSchema,
    validate: UpdateResident,
    handler: async (ctx, input) => {
      const { id, ...body } = input;
      if (body.unitId) await assertUnitInOrg(ctx, body.unitId);
      const row = await updateResident(ctx.db, ctx.actor.orgId, id, body);
      if (!row) throw notFound("resident");
      ctx.log.info(
        { orgId: ctx.actor.orgId, residentId: id, fields: Object.keys(body) },
        "resident updated",
      );
      return residentToJson(row);
    },
  }),

  defineOperation({
    id: "resident.delete",
    propertyScope: "refused",
    summary: "Delete a resident",
    risk: "destructive",
    http: {
      method: "delete",
      path: "/residents/{id}",
      tags: ["residents"],
      params: IdParam,
      status: 204,
      empty: true,
      description: "Deleted; calls and work orders keep a null residentId",
      errors: [401, 404, 422],
    },
    output: null as never,
    handler: async (ctx, input) => {
      const deleted = await deleteResident(
        ctx.db,
        ctx.actor.orgId,
        input.id,
        ctx.residentImportTransitions,
      );
      if (!deleted) throw notFound("resident");
      ctx.log.info({ orgId: ctx.actor.orgId, residentId: input.id }, "resident deleted");
      return null;
    },
    plan: async (ctx, input) => {
      const resident = await getResident(ctx.db, ctx.actor.orgId, input.id);
      if (!resident) throw notFound("resident");
      return { resident: { id: resident.id, name: resident.name } };
    },
  }),
];

async function assertUnitInOrg(ctx: OperationContext, unitId: string): Promise<void> {
  if (!(await unitBelongsToOrg(ctx.db, ctx.actor.orgId, unitId))) {
    throw invalidReference("unitId", "unit not found in this organization");
  }
}
