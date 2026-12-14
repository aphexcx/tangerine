import { z } from "@hono/zod-openapi";
import { and, eq, gte, inArray, or, sql } from "drizzle-orm";
import { isUniqueViolation } from "../../db/errors.js";
import { leadEvents, leadStatuses, leads, properties } from "../../db/schema.js";
import { badRequest, conflict, notFound } from "../../http/errors.js";
import {
  cursorCondition,
  cursorFromQuery,
  cursorOrder,
  page,
  pageQuery,
} from "../../http/pagination.js";
import { IdParam, listOf } from "../../http/schemas.js";
import {
  emitLead,
  findLead,
  findSamePersonLead,
  serializeLead,
  timeline,
} from "../../leads/store.js";
import { defineOperation, type Operation } from "../types.js";

const SAME_PERSON_CONFLICT = "An open lead already exists for this name and phone number";

const phone = z.string().regex(/^\+[1-9]\d{6,14}$/);
const fields = z.object({
  name: z.string().trim().min(1).max(200),
  phone,
  email: z.email().nullable().optional(),
  moveInDate: z.iso.date().nullable().optional(),
  bedrooms: z.number().min(0).max(100).nullable().optional(),
  budget: z.number().int().min(0).nullable().optional(),
  pets: z.string().max(1000).nullable().optional(),
  leaseLength: z.string().max(200).nullable().optional(),
  source: z.string().max(500).nullable().optional(),
  questions: z.array(z.string().max(1000)).max(100).optional(),
  notes: z.string().max(10000).nullable().optional(),
});
const Lead = fields
  .extend({
    id: z.uuid(),
    orgId: z.uuid(),
    propertyId: z.uuid(),
    email: z.string().nullable(),
    moveInDate: z.string().nullable(),
    bedrooms: z.number().nullable(),
    budget: z.number().nullable(),
    pets: z.string().nullable(),
    leaseLength: z.string().nullable(),
    source: z.string().nullable(),
    questions: z.array(z.string()),
    notes: z.string().nullable(),
    consent: z.boolean().nullable(),
    consentWording: z.string().nullable(),
    consentAt: z.iso.datetime().nullable(),
    summary: z.string().nullable(),
    nextStep: z.string().nullable(),
    createdCallId: z.string().nullable(),
    status: z.enum(leadStatuses),
    lostReason: z.string().nullable(),
    lastActivityAt: z.iso.datetime(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .openapi("Lead");
const Event = z.object({
  id: z.uuid(),
  leadId: z.uuid(),
  kind: z.enum(["call", "note", "status", "tour"]),
  callId: z.string().nullable(),
  tourCallId: z.string().nullable(),
  body: z.string().nullable(),
  status: z.enum(leadStatuses).nullable(),
  createdAt: z.iso.datetime(),
});
const create = fields.extend({ propertyId: z.uuid() }).strict();
const update = fields
  .partial()
  .extend({
    status: z.enum(leadStatuses).optional(),
    lostReason: z.string().trim().min(1).max(1000).nullable().optional(),
  })
  .strict();
const listQuery = pageQuery.extend({
  propertyId: z.uuid().optional(),
  status: z.enum(leadStatuses).optional(),
  changedSince: z.iso.datetime().optional(),
  phone: phone.optional(),
  q: z.string().trim().min(1).max(200).optional(),
  sort: z.enum(["created", "activity"]).default("created"),
  format: z.enum(["json", "csv"]).default("json"),
});

function csv(rows: ReturnType<typeof serializeLead>[]): string {
  const columns = [
    "id",
    "propertyId",
    "name",
    "phone",
    "email",
    "moveInDate",
    "bedrooms",
    "budget",
    "pets",
    "leaseLength",
    "source",
    "questions",
    "notes",
    "consent",
    "consentWording",
    "consentAt",
    "summary",
    "nextStep",
    "createdCallId",
    "status",
    "lostReason",
    "lastActivityAt",
    "createdAt",
    "updatedAt",
  ] as const;
  const cell = (value: unknown) => {
    const raw = Array.isArray(value) ? JSON.stringify(value) : String(value ?? "");
    const safe = /^[\t\r\n ]*[=+@-]/.test(raw) ? `'${raw}` : raw;
    return `"${safe.replaceAll('"', '""')}"`;
  };
  return [
    columns.join(","),
    ...rows.map((row) => columns.map((key) => cell(row[key])).join(",")),
  ].join("\r\n");
}

export const leadOperations: Operation[] = [
  defineOperation({
    id: "lead.list",
    propertyScope: "handler",
    summary: "List leads",
    risk: "read",
    http: {
      method: "get",
      path: "/leads",
      tags: ["leads"],
      query: listQuery,
      errors: [400, 401, 422],
    },
    output: listOf(Lead, "LeadList").extend({ csv: z.string().optional() }),
    handler: async (ctx, input) => {
      const activity = input.sort === "activity";
      const activityPrefix = "activity.";
      if (input.cursor && input.cursor.startsWith(activityPrefix) !== activity) {
        throw badRequest("cursor does not match sort");
      }
      const cursor = cursorFromQuery(
        activity && input.cursor ? input.cursor.slice(activityPrefix.length) : input.cursor,
      );
      const columns = {
        createdAt: activity ? leads.lastActivityAt : leads.createdAt,
        id: leads.id,
      };
      const digits = input.q?.replace(/\D/g, "") ?? "";
      const phoneLike =
        input.q !== undefined && /^[\d +().-]+$/.test(input.q) && digits.length >= 3;
      const rows = await ctx.db
        .select()
        .from(leads)
        .where(
          and(
            eq(leads.orgId, ctx.actor.orgId),
            ctx.actor.propertyIds === null
              ? undefined
              : inArray(leads.propertyId, [...ctx.actor.propertyIds]),
            input.propertyId ? eq(leads.propertyId, input.propertyId) : undefined,
            input.status ? eq(leads.status, input.status) : undefined,
            input.phone ? eq(leads.phone, input.phone) : undefined,
            input.q
              ? or(
                  sql`instr(casefold(${leads.name}), casefold(${input.q})) > 0`,
                  phoneLike
                    ? sql`instr(replace(${leads.phone}, '+', ''), ${digits}) > 0`
                    : undefined,
                )
              : undefined,
            input.changedSince ? gte(leads.updatedAt, new Date(input.changedSince)) : undefined,
            cursor ? cursorCondition(columns, cursor) : undefined,
          ),
        )
        .orderBy(...cursorOrder(columns))
        .limit(input.limit + 1);
      const result = page(
        rows.map((row) => ({
          id: row.id,
          createdAt: activity ? row.lastActivityAt : row.createdAt,
        })),
        input.limit,
      );
      const items = rows.slice(0, input.limit).map(serializeLead);
      const nextCursor =
        activity && result.nextCursor ? activityPrefix + result.nextCursor : result.nextCursor;
      return { items, nextCursor, ...(input.format === "csv" ? { csv: csv(items) } : {}) };
    },
  }),
  defineOperation({
    id: "lead.get",
    propertyScope: "handler",
    summary: "Read a lead and its timeline",
    risk: "read",
    http: {
      method: "get",
      path: "/leads/{id}",
      tags: ["leads"],
      params: IdParam,
      errors: [401, 404, 422],
    },
    output: Lead.extend({ timeline: z.array(Event) }),
    handler: async (ctx, input) => {
      const lead = await findLead(ctx.db, ctx.actor.orgId, input.id, ctx.actor.propertyIds);
      if (!lead) throw notFound("lead");
      return { ...serializeLead(lead), timeline: await timeline(ctx.db, lead.id) };
    },
  }),
  defineOperation({
    id: "lead.create",
    propertyScope: "handler",
    strictInput: true,
    summary: "Create a walk-in lead",
    risk: "write",
    http: {
      method: "post",
      path: "/leads",
      tags: ["leads"],
      body: create,
      status: 201,
      errors: [401, 404, 409, 422],
    },
    output: Lead,
    handler: async (ctx, input) => {
      const [property] = await ctx.db
        .select({ id: properties.id })
        .from(properties)
        .where(
          and(
            eq(properties.id, input.propertyId),
            eq(properties.orgId, ctx.actor.orgId),
            ctx.actor.propertyIds === null
              ? undefined
              : inArray(properties.id, [...ctx.actor.propertyIds]),
          ),
        );
      if (!property) throw notFound("property");
      if (await findSamePersonLead(ctx.db, { ...input, orgId: ctx.actor.orgId }))
        throw conflict(SAME_PERSON_CONFLICT);
      let lead: typeof leads.$inferSelect | undefined;
      try {
        [lead] = await ctx.db
          .insert(leads)
          .values({ ...input, orgId: ctx.actor.orgId })
          .returning();
      } catch (error) {
        if (isUniqueViolation(error)) throw conflict(SAME_PERSON_CONFLICT);
        throw error;
      }
      if (!lead) throw new Error("Lead creation failed");
      await emitLead(ctx.db, lead, "lead.created");
      return serializeLead(lead);
    },
  }),
  defineOperation({
    id: "lead.update",
    propertyScope: "handler",
    strictInput: true,
    summary: "Update a lead",
    risk: "write",
    http: {
      method: "patch",
      path: "/leads/{id}",
      tags: ["leads"],
      params: IdParam,
      body: update,
      errors: [401, 404, 409, 422],
    },
    output: Lead,
    handler: async (ctx, input) => {
      const current = await findLead(ctx.db, ctx.actor.orgId, input.id, ctx.actor.propertyIds);
      if (!current) throw notFound("lead");
      const { id, ...changes } = input;
      const status = changes.status ?? current.status;
      const lostReason = status === "lost" ? (changes.lostReason ?? current.lostReason) : null;
      if (status === "lost" && !lostReason) throw conflict("A lost reason is required");
      let lead: typeof leads.$inferSelect | undefined;
      try {
        [lead] = await ctx.db
          .update(leads)
          .set({
            ...changes,
            lostReason,
            ...(changes.phone && changes.phone !== current.phone
              ? { consent: null, consentWording: null, consentAt: null }
              : {}),
            lastActivityAt: new Date(),
          })
          .where(eq(leads.id, id))
          .returning();
      } catch (error) {
        if (isUniqueViolation(error)) throw conflict(SAME_PERSON_CONFLICT);
        throw error;
      }
      if (!lead) throw notFound("lead");
      if (lead.status !== current.status)
        await ctx.db
          .insert(leadEvents)
          .values({ leadId: id, kind: "status", status: lead.status, body: lead.lostReason });
      await emitLead(ctx.db, lead, "lead.updated");
      return serializeLead(lead);
    },
  }),
  defineOperation({
    id: "lead.add-note",
    propertyScope: "handler",
    strictInput: true,
    summary: "Add a lead note",
    risk: "write",
    http: {
      method: "post",
      path: "/leads/{id}/notes",
      tags: ["leads"],
      params: IdParam,
      body: z.object({ body: z.string().trim().min(1).max(10000) }).strict(),
      status: 201,
      errors: [401, 404, 422],
    },
    output: Event,
    handler: async (ctx, input) => {
      const current = await findLead(ctx.db, ctx.actor.orgId, input.id, ctx.actor.propertyIds);
      if (!current) throw notFound("lead");
      const [event] = await ctx.db
        .insert(leadEvents)
        .values({ leadId: input.id, kind: "note", body: input.body })
        .returning();
      const [lead] = await ctx.db
        .update(leads)
        .set({ lastActivityAt: new Date() })
        .where(eq(leads.id, input.id))
        .returning();
      if (!event || !lead) throw new Error("Lead note creation failed");
      await emitLead(ctx.db, lead, "lead.updated");
      const { summaryPending: _pending, summaryRetryAt: _retryAt, ...publicEvent } = event;
      return { ...publicEvent, createdAt: event.createdAt.toISOString() };
    },
  }),
  defineOperation({
    id: "lead.delete",
    propertyScope: "handler",
    summary: "Delete a lead",
    risk: "destructive",
    http: {
      method: "delete",
      path: "/leads/{id}",
      tags: ["leads"],
      params: IdParam,
      empty: true,
      status: 204,
      errors: [401, 404, 422],
    },
    handler: async (ctx, input) => {
      const lead = await findLead(ctx.db, ctx.actor.orgId, input.id, ctx.actor.propertyIds);
      if (!lead) throw notFound("lead");
      await ctx.db.delete(leads).where(eq(leads.id, lead.id));
      return null;
    },
    plan: async (ctx, input) => {
      const lead = await findLead(ctx.db, ctx.actor.orgId, input.id, ctx.actor.propertyIds);
      if (!lead) throw notFound("lead");
      return { leadId: lead.id, propertyId: lead.propertyId, deletes: "the lead and its timeline" };
    },
  }),
];
