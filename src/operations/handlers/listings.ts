import { isDeepStrictEqual } from "node:util";
import { z } from "@hono/zod-openapi";
import { and, eq } from "drizzle-orm";
import { listings, properties, propertyFacts, units } from "../../db/schema.js";
import { ApiError, notFound } from "../../http/errors.js";
import {
  Facts,
  FactsInput,
  Listing,
  type ListingData,
  ListingInput,
  validateListing,
} from "../../listings/schemas.js";
import { defineOperation, type Operation, type OperationContext } from "../types.js";

const propertyParam = z.object({ propertyId: z.uuid() });
const listingParam = propertyParam.extend({ listingId: z.uuid() });
const replacement = ListingInput.extend({ id: z.uuid() });
const listOutput = z.object({ items: z.array(Listing) });

async function property(ctx: OperationContext, propertyId: string) {
  if (ctx.actor.propertyIds !== null && !ctx.actor.propertyIds.includes(propertyId))
    throw notFound("property");
  const [row] = await ctx.db
    .select()
    .from(properties)
    .where(and(eq(properties.id, propertyId), eq(properties.orgId, ctx.actor.orgId)));
  if (!row) throw notFound("property");
  return row;
}

async function validate(
  ctx: OperationContext,
  propertyId: string,
  data: ListingData,
  timezone: string,
) {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const error = validateListing(data, today);
  if (error) throw new ApiError(422, "validation_error", error);
  if (data.unitId) {
    const [unit] = await ctx.db
      .select({ id: units.id })
      .from(units)
      .where(and(eq(units.id, data.unitId), eq(units.propertyId, propertyId)));
    if (!unit) throw new ApiError(422, "validation_error", "unit does not belong to property");
  }
}

function json(row: typeof listings.$inferSelect) {
  return Listing.parse({
    ...row.data,
    id: row.id,
    propertyId: row.propertyId,
    unitId: row.unitId,
    updatedAt: row.updatedAt.toISOString(),
    confirmedAt: row.confirmedAt.toISOString(),
  });
}

async function one(ctx: OperationContext, propertyId: string, listingId: string) {
  await property(ctx, propertyId);
  const [row] = await ctx.db
    .select()
    .from(listings)
    .where(and(eq(listings.id, listingId), eq(listings.propertyId, propertyId)));
  if (!row) throw notFound("listing");
  return row;
}

export const listingOperations: Operation[] = [
  defineOperation({
    id: "listing.list",
    propertyScope: "handler",
    summary: "List property listings",
    risk: "read",
    unpaginated: true,
    http: {
      method: "get",
      path: "/properties/{propertyId}/listings",
      tags: ["listings"],
      params: propertyParam,
    },
    output: listOutput,
    handler: async (ctx, { propertyId }) => {
      await property(ctx, propertyId);
      const rows = await ctx.db
        .select()
        .from(listings)
        .where(eq(listings.propertyId, propertyId))
        .orderBy(listings.id);
      return { items: rows.map(json) };
    },
  }),
  defineOperation({
    id: "listing.get",
    propertyScope: "handler",
    summary: "Read a listing",
    risk: "read",
    http: {
      method: "get",
      path: "/properties/{propertyId}/listings/{listingId}",
      tags: ["listings"],
      params: listingParam,
    },
    output: Listing,
    handler: async (ctx, input) => json(await one(ctx, input.propertyId, input.listingId)),
  }),
  defineOperation({
    id: "listing.create",
    propertyScope: "handler",
    summary: "Create a listing",
    risk: "write",
    http: {
      method: "post",
      path: "/properties/{propertyId}/listings",
      tags: ["listings"],
      params: propertyParam,
      body: ListingInput,
      status: 201,
    },
    output: Listing,
    handler: async (ctx, { propertyId, ...data }) => {
      const p = await property(ctx, propertyId);
      await validate(ctx, propertyId, data, p.timezone);
      const now = new Date();
      const [row] = await ctx.db
        .insert(listings)
        .values({ propertyId, unitId: data.unitId, data, updatedAt: now, confirmedAt: now })
        .returning();
      if (!row) throw new Error("listing insert failed");
      return json(row);
    },
  }),
  defineOperation({
    id: "listing.update",
    propertyScope: "handler",
    summary: "Replace a listing",
    risk: "write",
    http: {
      method: "put",
      path: "/properties/{propertyId}/listings/{listingId}",
      tags: ["listings"],
      params: listingParam,
      body: ListingInput,
    },
    output: Listing,
    handler: async (ctx, { propertyId, listingId, ...data }) => {
      const old = await one(ctx, propertyId, listingId);
      const p = await property(ctx, propertyId);
      await validate(ctx, propertyId, data, p.timezone);
      const now = new Date();
      const changed = !isDeepStrictEqual(old.data, data) || old.unitId !== data.unitId;
      const [row] = await ctx.db
        .update(listings)
        .set({
          data,
          unitId: data.unitId,
          updatedAt: changed ? now : old.updatedAt,
          confirmedAt: now,
        })
        .where(and(eq(listings.id, listingId), eq(listings.propertyId, propertyId)))
        .returning();
      if (!row) throw notFound("listing");
      return json(row);
    },
  }),
  defineOperation({
    id: "listing.delete",
    propertyScope: "handler",
    summary: "Delete a listing",
    risk: "write",
    http: {
      method: "delete",
      path: "/properties/{propertyId}/listings/{listingId}",
      tags: ["listings"],
      params: listingParam,
      status: 204,
      empty: true,
    },
    handler: async (ctx, input) => {
      await one(ctx, input.propertyId, input.listingId);
      await ctx.db
        .delete(listings)
        .where(and(eq(listings.id, input.listingId), eq(listings.propertyId, input.propertyId)));
      return null;
    },
  }),
  defineOperation({
    id: "listing.replace-all",
    propertyScope: "handler",
    summary: "Replace all listings for a property",
    risk: "write",
    transactional: true,
    http: {
      method: "put",
      path: "/properties/{propertyId}/listings",
      tags: ["listings"],
      params: propertyParam,
      body: z.object({ items: z.array(replacement).max(1000) }),
    },
    output: listOutput,
    handler: async (ctx, { propertyId, items }) => {
      const p = await property(ctx, propertyId);
      if (new Set(items.map((item) => item.id)).size !== items.length)
        throw new ApiError(422, "validation_error", "listing ids must be unique");
      for (const { id: _id, ...data } of items) {
        await validate(ctx, propertyId, data, p.timezone);
      }
      const existing = await ctx.db
        .select()
        .from(listings)
        .where(eq(listings.propertyId, propertyId));
      const ids = new Set(items.map((item) => item.id));
      const now = new Date();
      for (const row of existing)
        if (!ids.has(row.id))
          await ctx.db
            .delete(listings)
            .where(and(eq(listings.propertyId, propertyId), eq(listings.id, row.id)));
      for (const { id, ...data } of items) {
        const old = existing.find((row) => row.id === id);
        if (!old)
          await ctx.db.insert(listings).values({
            id,
            propertyId,
            unitId: data.unitId,
            data,
            updatedAt: now,
            confirmedAt: now,
          });
        else {
          const changed = !isDeepStrictEqual(old.data, data) || old.unitId !== data.unitId;
          await ctx.db
            .update(listings)
            .set({
              data,
              unitId: data.unitId,
              updatedAt: changed ? now : old.updatedAt,
              confirmedAt: now,
            })
            .where(and(eq(listings.propertyId, propertyId), eq(listings.id, id)));
        }
      }
      const rows = await ctx.db
        .select()
        .from(listings)
        .where(eq(listings.propertyId, propertyId))
        .orderBy(listings.id);
      return { items: rows.map(json) };
    },
  }),
  defineOperation({
    id: "property-facts.get",
    propertyScope: "handler",
    summary: "Read structured property facts",
    risk: "read",
    http: {
      method: "get",
      path: "/properties/{propertyId}/facts",
      tags: ["property-facts"],
      params: propertyParam,
    },
    output: Facts,
    handler: async (ctx, { propertyId }) => {
      await property(ctx, propertyId);
      const [row] = await ctx.db
        .select()
        .from(propertyFacts)
        .where(eq(propertyFacts.propertyId, propertyId));
      if (!row) throw notFound("property facts");
      return Facts.parse({ ...row.data, propertyId, updatedAt: row.updatedAt.toISOString() });
    },
  }),
  defineOperation({
    id: "property-facts.put",
    propertyScope: "handler",
    summary: "Replace structured property facts",
    risk: "write",
    http: {
      method: "put",
      path: "/properties/{propertyId}/facts",
      tags: ["property-facts"],
      params: propertyParam,
      body: FactsInput,
    },
    output: Facts,
    handler: async (ctx, { propertyId, ...data }) => {
      await property(ctx, propertyId);
      const [row] = await ctx.db
        .insert(propertyFacts)
        .values({ propertyId, data })
        .onConflictDoUpdate({
          target: propertyFacts.propertyId,
          set: { data, updatedAt: new Date() },
        })
        .returning();
      if (!row) throw new Error("facts write failed");
      return Facts.parse({ ...row.data, propertyId, updatedAt: row.updatedAt.toISOString() });
    },
  }),
];
