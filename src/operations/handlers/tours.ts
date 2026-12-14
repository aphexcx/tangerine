import { createHash, randomBytes } from "node:crypto";
import { z } from "@hono/zod-openapi";
import { and, eq, gte, inArray, lte } from "drizzle-orm";
import { properties, tourFeeds, tourSettings, tours } from "../../db/schema.js";
import { conflict, notFound } from "../../http/errors.js";
import { findLead } from "../../leads/store.js";
import { calendarForProperty } from "../../tours/calendar.js";
import { LocalTime, Schedule } from "../../tours/schedule.js";
import { bookTour, changeTour, serializeTour, slots } from "../../tours/store.js";
import { defineOperation, type Operation, type OperationContext } from "../types.js";

const propertyParam = z.object({ propertyId: z.uuid() });
const tourParam = z.object({ id: z.uuid() });
const status = z.enum(["booked", "completed", "cancelled", "no_show"]);
const tourOutput = z.object({
  id: z.uuid(),
  orgId: z.uuid(),
  propertyId: z.uuid(),
  leadId: z.uuid(),
  listingId: z.uuid().nullable(),
  startAt: z.iso.datetime(),
  endAt: z.iso.datetime(),
  timezone: z.string(),
  status,
  guide: z.string().nullable(),
  notes: z.string().nullable(),
  sourceCallId: z.string().nullable(),
  createdBy: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
const create = z
  .object({
    propertyId: z.uuid(),
    leadId: z.uuid(),
    listingId: z.uuid().nullable().default(null),
    startAt: z.iso.datetime(),
    guide: z.string().nullable().default(null),
    notes: z.string().max(10000).nullable().default(null),
  })
  .strict();
const update = z
  .object({
    startAt: z.iso.datetime().optional(),
    status: status.optional(),
    guide: z.string().nullable().optional(),
    notes: z.string().max(10000).nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "At least one field is required");

async function property(ctx: OperationContext, id: string) {
  const [row] = await ctx.db
    .select()
    .from(properties)
    .where(
      and(
        eq(properties.id, id),
        eq(properties.orgId, ctx.actor.orgId),
        ctx.actor.propertyIds === null
          ? undefined
          : inArray(properties.id, [...ctx.actor.propertyIds]),
      ),
    );
  if (!row) throw notFound("property");
  return row;
}

async function tour(ctx: OperationContext, id: string) {
  const [row] = await ctx.db
    .select()
    .from(tours)
    .where(
      and(
        eq(tours.id, id),
        eq(tours.orgId, ctx.actor.orgId),
        ctx.actor.propertyIds === null
          ? undefined
          : inArray(tours.propertyId, [...ctx.actor.propertyIds]),
      ),
    );
  if (!row) throw notFound("tour");
  return row;
}

const feedOutput = z.object({ url: z.url() });
async function makeFeed(ctx: OperationContext, propertyId: string, rotate: boolean) {
  await property(ctx, propertyId);
  const [existing] = await ctx.db
    .select()
    .from(tourFeeds)
    .where(eq(tourFeeds.propertyId, propertyId));
  if (existing && !rotate) throw conflict("Calendar feed already exists");
  if (!existing && rotate) throw notFound("calendar feed");
  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  await ctx.db
    .insert(tourFeeds)
    .values({ propertyId, tokenHash })
    .onConflictDoUpdate({ target: tourFeeds.propertyId, set: { tokenHash } });
  return { url: new URL(`/calendar/${token}`, ctx.config.PUBLIC_BASE_URL).toString() };
}

export const tourOperations: Operation[] = [
  defineOperation({
    id: "tour.calendar-get",
    propertyScope: "handler",
    summary: "Read the property tour calendar",
    risk: "read",
    http: {
      method: "get",
      path: "/properties/{propertyId}/tour-calendar",
      tags: ["tours"],
      params: propertyParam,
    },
    output: z.object({ calendar: z.string() }),
    handler: async (ctx, input) => {
      await property(ctx, input.propertyId);
      return { calendar: await calendarForProperty(ctx.db, input.propertyId) };
    },
  }),
  defineOperation({
    id: "tour.settings-get",
    propertyScope: "handler",
    summary: "Read tour settings",
    risk: "read",
    http: {
      method: "get",
      path: "/properties/{propertyId}/tour-settings",
      tags: ["tours"],
      params: propertyParam,
    },
    output: z.object({ settings: Schedule.nullable() }),
    handler: async (ctx, input) => {
      await property(ctx, input.propertyId);
      const [row] = await ctx.db
        .select()
        .from(tourSettings)
        .where(eq(tourSettings.propertyId, input.propertyId));
      return { settings: row ? Schedule.parse(row.data) : null };
    },
  }),
  defineOperation({
    id: "tour.settings-put",
    propertyScope: "handler",
    summary: "Replace tour settings",
    risk: "write",
    http: {
      method: "put",
      path: "/properties/{propertyId}/tour-settings",
      tags: ["tours"],
      params: propertyParam,
      body: Schedule,
    },
    output: Schedule.extend({ propertyId: z.uuid() }),
    handler: async (ctx, input) => {
      const { propertyId, ...data } = input;
      await property(ctx, propertyId);
      const settings = Schedule.parse(data);
      await ctx.db
        .insert(tourSettings)
        .values({ propertyId, data: settings })
        .onConflictDoUpdate({
          target: tourSettings.propertyId,
          set: { data: settings, updatedAt: new Date() },
        });
      return { ...settings, propertyId };
    },
  }),
  defineOperation({
    id: "tour.slots",
    propertyScope: "handler",
    summary: "List available tour slots",
    risk: "read",
    http: {
      method: "get",
      path: "/properties/{propertyId}/tour-slots",
      tags: ["tours"],
      params: propertyParam,
      query: z.object({
        from: z.iso.date(),
        through: z.iso.date(),
        earliest: LocalTime.optional(),
        latest: LocalTime.optional(),
      }),
    },
    output: z.object({
      configured: z.boolean(),
      meetingInstructions: z.string().nullable(),
      slots: z.array(z.object({ start: z.iso.datetime(), end: z.iso.datetime() })),
    }),
    handler: async (ctx, input) => {
      const result = await slots(
        ctx.db,
        await property(ctx, input.propertyId),
        input.from,
        input.through,
        new Date(),
        undefined,
        { earliest: input.earliest, latest: input.latest },
      );
      return { ...result, slots: result.slots.slice(0, 6) };
    },
  }),
  defineOperation({
    id: "tour.list",
    propertyScope: "handler",
    summary: "List tours",
    risk: "read",
    unpaginated: true,
    http: {
      method: "get",
      path: "/tours",
      tags: ["tours"],
      query: z.object({
        propertyId: z.uuid().optional(),
        leadId: z.uuid().optional(),
        from: z.iso.datetime().optional(),
        through: z.iso.datetime().optional(),
        status: status.optional(),
      }),
    },
    output: z.object({ items: z.array(tourOutput) }),
    handler: async (ctx, input) => {
      if (input.propertyId) await property(ctx, input.propertyId);
      if (
        input.leadId &&
        !(await findLead(ctx.db, ctx.actor.orgId, input.leadId, ctx.actor.propertyIds))
      )
        throw notFound("lead");
      const rows = await ctx.db
        .select()
        .from(tours)
        .where(
          and(
            eq(tours.orgId, ctx.actor.orgId),
            ctx.actor.propertyIds === null
              ? undefined
              : inArray(tours.propertyId, [...ctx.actor.propertyIds]),
            input.propertyId ? eq(tours.propertyId, input.propertyId) : undefined,
            input.leadId ? eq(tours.leadId, input.leadId) : undefined,
            input.from ? gte(tours.startAt, new Date(input.from)) : undefined,
            input.through ? lte(tours.startAt, new Date(input.through)) : undefined,
            input.status ? eq(tours.status, input.status) : undefined,
          ),
        )
        .orderBy(tours.startAt, tours.id);
      return { items: rows.map(serializeTour) };
    },
  }),
  defineOperation({
    id: "tour.get",
    propertyScope: "handler",
    summary: "Read a tour",
    risk: "read",
    http: { method: "get", path: "/tours/{id}", tags: ["tours"], params: tourParam },
    output: tourOutput,
    handler: async (ctx, input) => serializeTour(await tour(ctx, input.id)),
  }),
  defineOperation({
    id: "tour.create",
    propertyScope: "handler",
    summary: "Book a tour",
    risk: "write",
    http: {
      method: "post",
      path: "/tours",
      tags: ["tours"],
      body: create,
      status: 201,
      errors: [404, 409],
    },
    output: tourOutput,
    handler: async (ctx, input) =>
      serializeTour(
        await bookTour(ctx.db, {
          ...input,
          property: await property(ctx, input.propertyId),
          startAt: new Date(input.startAt),
          sourceCallId: null,
          createdBy: ctx.actor.keyId ?? "operator",
        }),
      ),
  }),
  defineOperation({
    id: "tour.update",
    propertyScope: "handler",
    summary: "Change a tour",
    risk: "write",
    validate: update,
    http: {
      method: "patch",
      path: "/tours/{id}",
      tags: ["tours"],
      params: tourParam,
      body: update,
      errors: [404, 409],
    },
    output: tourOutput,
    handler: async (ctx, input) => {
      const { id, startAt, ...changes } = input;
      const current = await tour(ctx, id);
      return serializeTour(
        await changeTour(ctx.db, await property(ctx, current.propertyId), current, {
          ...changes,
          ...(startAt ? { startAt: new Date(startAt) } : {}),
        }),
      );
    },
  }),
  defineOperation({
    id: "tour.cancel",
    propertyScope: "handler",
    summary: "Cancel a tour",
    risk: "write",
    http: {
      method: "post",
      path: "/tours/{id}/cancel",
      tags: ["tours"],
      params: tourParam,
      errors: [404, 409],
    },
    output: tourOutput,
    handler: async (ctx, input) => {
      const current = await tour(ctx, input.id);
      return serializeTour(
        await changeTour(ctx.db, await property(ctx, current.propertyId), current, {
          status: "cancelled",
        }),
      );
    },
  }),
  defineOperation({
    id: "tour.feed-create",
    propertyScope: "handler",
    summary:
      "Create a calendar feed URL. It is a secret to hand to the office, not to repeat elsewhere.",
    risk: "write",
    notIdempotent: "secret-response",
    scope: "admin",
    http: {
      method: "post",
      path: "/properties/{propertyId}/tour-feed",
      tags: ["tours"],
      params: propertyParam,
      status: 201,
    },
    output: feedOutput,
    handler: async (ctx, input) => makeFeed(ctx, input.propertyId, false),
  }),
  defineOperation({
    id: "tour.feed-rotate",
    propertyScope: "handler",
    summary:
      "Rotate a calendar feed URL. It is a secret to hand to the office, not to repeat elsewhere.",
    risk: "write",
    notIdempotent: "secret-response",
    scope: "admin",
    http: {
      method: "post",
      path: "/properties/{propertyId}/tour-feed/rotate",
      tags: ["tours"],
      params: propertyParam,
    },
    output: feedOutput,
    handler: async (ctx, input) => makeFeed(ctx, input.propertyId, true),
  }),
  defineOperation({
    id: "tour.feed-revoke",
    propertyScope: "handler",
    summary:
      "Revoke a calendar feed URL. The URL is a secret to hand to the office, not to repeat elsewhere.",
    risk: "write",
    scope: "admin",
    http: {
      method: "delete",
      path: "/properties/{propertyId}/tour-feed",
      tags: ["tours"],
      params: propertyParam,
    },
    output: z.object({ revoked: z.boolean() }),
    handler: async (ctx, input) => {
      await property(ctx, input.propertyId);
      const rows = await ctx.db
        .delete(tourFeeds)
        .where(eq(tourFeeds.propertyId, input.propertyId))
        .returning();
      return { revoked: rows.length > 0 };
    },
  }),
];
