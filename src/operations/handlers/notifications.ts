import { randomUUID } from "node:crypto";
import { z } from "@hono/zod-openapi";
import { and, desc, eq, gte, inArray, isNull, lt, or } from "drizzle-orm";
import {
  notificationConfirmationRequests,
  notificationContacts,
  notificationDeliveries,
  notificationDigestActivation,
  notificationDigestRuns,
  notificationKinds,
  notificationSettings,
  organizations,
  properties,
} from "../../db/schema.js";
import { forbidden, notFound } from "../../http/errors.js";
import { IdParam } from "../../http/schemas.js";
import {
  hostedRecipient,
  hostedRecipientStatuses,
  transportConfigured,
} from "../../notifications/transport.js";
import { defineOperation, type Operation, type OperationContext } from "../types.js";

const contactFields = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.email().max(254),
  phone: z
    .string()
    .regex(/^\+[1-9]\d{6,14}$/)
    .nullable()
    .optional(),
  kinds: z.array(z.enum(notificationKinds)).max(notificationKinds.length),
  digest: z.boolean(),
});
const updateContact = contactFields
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one contact field is required",
  })
  .meta({ anyOf: Object.keys(contactFields.shape).map((key) => ({ required: [key] })) });
const contact = contactFields.extend({
  id: z.uuid(),
  orgId: z.uuid(),
  propertyId: z.uuid().nullable(),
  phone: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  confirmationState: z.enum(["not_needed", "pending", "confirmed", "unknown"]),
});
const settings = z.object({
  digestEnabled: z.boolean(),
  digestHour: z.number().int().min(0).max(23),
  skipEmpty: z.boolean(),
});
const propertyParam = z.object({ propertyId: z.uuid() });
const contactJson = (ctx: OperationContext, row: typeof notificationContacts.$inferSelect) => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  confirmationState:
    (ctx.config.SMTP_HOST && ctx.config.SMTP_FROM) || !ctx.config.CONTROL_PLANE_BRIDGE_URL
      ? ("not_needed" as const)
      : ("unknown" as const),
});

async function enrichContact(ctx: OperationContext, output: z.infer<typeof contact>) {
  if ((ctx.config.SMTP_HOST && ctx.config.SMTP_FROM) || !ctx.config.CONTROL_PLANE_BRIDGE_URL)
    return { ...output, confirmationState: "not_needed" as const };
  try {
    return {
      ...output,
      confirmationState: await hostedRecipient(ctx.config, ctx.actor.orgId, output.email),
    };
  } catch {
    return { ...output, confirmationState: "unknown" as const };
  }
}

async function queueConfirmation(
  ctx: OperationContext,
  row: typeof notificationContacts.$inferSelect,
) {
  if ((ctx.config.SMTP_HOST && ctx.config.SMTP_FROM) || !ctx.config.CONTROL_PLANE_BRIDGE_URL)
    return;
  const [property] = row.propertyId
    ? await ctx.db
        .select()
        .from(properties)
        .where(and(eq(properties.orgId, ctx.actor.orgId), eq(properties.id, row.propertyId)))
        .limit(1)
    : [];
  const [organization] = await ctx.db
    .select({ name: organizations.name })
    .from(organizations)
    .where(eq(organizations.id, ctx.actor.orgId));
  if (!organization) throw new Error("Organization unavailable");
  await ctx.db.insert(notificationConfirmationRequests).values({
    orgId: ctx.actor.orgId,
    contactId: row.id,
    recipient: row.email,
    propertyName:
      (property?.name ?? organization.name)
        .replace(/[\r\n]+/g, " ")
        .trim()
        .slice(0, 200) || "Your office",
  });
}

async function requireProperty(ctx: OperationContext, id: string) {
  const [property] = await ctx.db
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
  if (!property) throw notFound("property");
  return property;
}

async function requireContact(ctx: OperationContext, id: string) {
  const [row] = await ctx.db
    .select()
    .from(notificationContacts)
    .where(
      and(
        eq(notificationContacts.id, id),
        eq(notificationContacts.orgId, ctx.actor.orgId),
        ctx.actor.propertyIds === null
          ? undefined
          : inArray(notificationContacts.propertyId, [...ctx.actor.propertyIds]),
      ),
    );
  if (!row) throw notFound("notification contact");
  return row;
}

export const notificationOperations: Operation[] = [
  defineOperation({
    id: "notification-contact.list",
    propertyScope: "handler",
    summary:
      "List contacts and confirmation status; unknown means ask again later, and hosted emergency email requires confirmation",
    risk: "read",
    transactional: false,
    unpaginated: true,
    http: {
      method: "get",
      path: "/notification-contacts",
      tags: ["notifications"],
      query: z.object({ propertyId: z.uuid().optional() }),
    },
    output: z.object({ items: z.array(contact) }),
    handler: async (ctx, input) => {
      if (input.propertyId) await requireProperty(ctx, input.propertyId);
      const rows = await ctx.db
        .select()
        .from(notificationContacts)
        .where(
          and(
            eq(notificationContacts.orgId, ctx.actor.orgId),
            ctx.actor.propertyIds === null
              ? undefined
              : inArray(notificationContacts.propertyId, [...ctx.actor.propertyIds]),
            input.propertyId
              ? or(
                  eq(notificationContacts.propertyId, input.propertyId),
                  ctx.actor.propertyIds === null
                    ? isNull(notificationContacts.propertyId)
                    : undefined,
                )
              : undefined,
          ),
        );
      if ((ctx.config.SMTP_HOST && ctx.config.SMTP_FROM) || !ctx.config.CONTROL_PLANE_BRIDGE_URL)
        return { items: rows.map((row) => contactJson(ctx, row)) };
      const addresses = [
        ...new Map(rows.map((row) => [row.email.toLowerCase(), row.email])).values(),
      ];
      const statuses = new Map<string, "pending" | "confirmed" | "unknown">();
      for (let offset = 0; offset < addresses.length; offset += 100) {
        const batch = addresses.slice(offset, offset + 100);
        try {
          const values = await hostedRecipientStatuses(ctx.config, ctx.actor.orgId, batch);
          batch.forEach((address, i) => {
            statuses.set(address.toLowerCase(), values[i] ?? "unknown");
          });
        } catch {
          batch.forEach((address) => {
            statuses.set(address.toLowerCase(), "unknown");
          });
          break;
        }
      }
      return {
        items: rows.map((row) => ({
          ...contactJson(ctx, row),
          confirmationState: statuses.get(row.email.toLowerCase()) ?? ("unknown" as const),
        })),
      };
    },
  }),
  defineOperation({
    id: "notification-contact.create",
    propertyScope: "handler",
    summary:
      "Create a contact; unknown confirmation status means ask again later, and hosted emergency email requires confirmation",
    risk: "write",
    idempotencyKey: "optional",
    strictInput: true,
    http: {
      method: "post",
      path: "/notification-contacts",
      tags: ["notifications"],
      body: contactFields.extend({ propertyId: z.uuid().nullable() }).strict(),
      status: 201,
    },
    output: contact,
    afterCommit: enrichContact,
    handler: async (ctx, input) => {
      if (input.propertyId) await requireProperty(ctx, input.propertyId);
      else if (ctx.actor.propertyIds !== null)
        throw forbidden("An organization-wide key is required");
      const [row] = await ctx.db
        .insert(notificationContacts)
        .values({ ...input, orgId: ctx.actor.orgId })
        .returning();
      if (!row) throw new Error("Contact creation failed");
      await queueConfirmation(ctx, row);
      return contactJson(ctx, row);
    },
  }),
  defineOperation({
    id: "notification-contact.update",
    propertyScope: "handler",
    summary:
      "Update a contact; unknown confirmation status means ask again later, and hosted emergency email requires confirmation",
    risk: "write",
    strictInput: true,
    http: {
      method: "patch",
      path: "/notification-contacts/{id}",
      tags: ["notifications"],
      params: IdParam,
      body: updateContact,
    },
    validate: updateContact,
    output: contact,
    afterCommit: enrichContact,
    handler: async (ctx, input) => {
      const previous = await requireContact(ctx, input.id);
      const { id, ...changes } = input;
      const [row] = await ctx.db
        .update(notificationContacts)
        .set(changes)
        .where(
          and(eq(notificationContacts.id, id), eq(notificationContacts.orgId, ctx.actor.orgId)),
        )
        .returning();
      if (!row) throw notFound("notification contact");
      if (previous.email !== row.email) {
        await ctx.db
          .delete(notificationConfirmationRequests)
          .where(
            and(
              eq(notificationConfirmationRequests.orgId, ctx.actor.orgId),
              eq(notificationConfirmationRequests.contactId, row.id),
            ),
          );
        await queueConfirmation(ctx, row);
      }
      return contactJson(ctx, row);
    },
  }),
  defineOperation({
    id: "notification-contact.delete",
    propertyScope: "handler",
    summary: "Delete a notification contact",
    risk: "write",
    http: {
      method: "delete",
      path: "/notification-contacts/{id}",
      tags: ["notifications"],
      params: IdParam,
    },
    output: z.object({ deleted: z.boolean() }),
    handler: async (ctx, input) => {
      await requireContact(ctx, input.id);
      await ctx.db
        .update(notificationDeliveries)
        .set({ status: "failed", lastError: "Notification contact was deleted" })
        .where(
          and(
            eq(notificationDeliveries.orgId, ctx.actor.orgId),
            eq(notificationDeliveries.contactId, input.id),
            inArray(notificationDeliveries.status, ["pending", "not_configured"]),
          ),
        );
      await ctx.db
        .delete(notificationContacts)
        .where(
          and(
            eq(notificationContacts.id, input.id),
            eq(notificationContacts.orgId, ctx.actor.orgId),
          ),
        );
      return { deleted: true };
    },
  }),
  defineOperation({
    id: "notification-settings.get",
    propertyScope: "handler",
    summary: "Get property notification settings",
    risk: "read",
    http: {
      method: "get",
      path: "/properties/{propertyId}/notification-settings",
      tags: ["notifications"],
      params: propertyParam,
    },
    output: settings.extend({ propertyId: z.uuid() }),
    handler: async (ctx, input) => {
      await requireProperty(ctx, input.propertyId);
      const [row] = await ctx.db
        .select()
        .from(notificationSettings)
        .where(eq(notificationSettings.propertyId, input.propertyId));
      return {
        propertyId: input.propertyId,
        digestEnabled: row?.digestEnabled ?? true,
        digestHour: row?.digestHour ?? 8,
        skipEmpty: row?.skipEmpty ?? true,
      };
    },
  }),
  defineOperation({
    id: "notification-settings.put",
    propertyScope: "handler",
    summary: "Set property notification settings",
    risk: "write",
    strictInput: true,
    http: {
      method: "put",
      path: "/properties/{propertyId}/notification-settings",
      tags: ["notifications"],
      params: propertyParam,
      body: settings.strict(),
    },
    output: settings.extend({ propertyId: z.uuid() }),
    handler: async (ctx, input) => {
      await requireProperty(ctx, input.propertyId);
      const { propertyId, ...values } = input;
      const [previous] = await ctx.db
        .select()
        .from(notificationSettings)
        .where(eq(notificationSettings.propertyId, propertyId));
      if (previous?.digestEnabled === false && values.digestEnabled) {
        await ctx.db
          .delete(notificationDigestRuns)
          .where(eq(notificationDigestRuns.propertyId, propertyId));
        await ctx.db
          .insert(notificationDigestActivation)
          .values({ propertyId, activatedAt: new Date() })
          .onConflictDoUpdate({
            target: notificationDigestActivation.propertyId,
            set: { activatedAt: new Date() },
          });
      }
      await ctx.db
        .insert(notificationSettings)
        .values({ propertyId, orgId: ctx.actor.orgId, ...values })
        .onConflictDoUpdate({ target: notificationSettings.propertyId, set: values });
      return input;
    },
  }),
  defineOperation({
    id: "notification-delivery.list",
    propertyScope: "handler",
    summary: "List property notification deliveries",
    risk: "read",
    unpaginated: true,
    http: {
      method: "get",
      path: "/properties/{propertyId}/notification-deliveries",
      tags: ["notifications"],
      params: propertyParam,
      query: z.object({ from: z.iso.datetime(), to: z.iso.datetime() }),
    },
    output: z.object({
      items: z.array(
        z.object({
          id: z.uuid(),
          propertyId: z.uuid(),
          contactId: z.string(),
          channel: z.string(),
          kind: z.string(),
          recipient: z.string(),
          status: z.string(),
          attempts: z.number(),
          lastError: z.string().nullable(),
          createdAt: z.iso.datetime(),
          updatedAt: z.iso.datetime(),
        }),
      ),
    }),
    handler: async (ctx, input) => {
      await requireProperty(ctx, input.propertyId);
      const rows = await ctx.db
        .select()
        .from(notificationDeliveries)
        .where(
          and(
            eq(notificationDeliveries.orgId, ctx.actor.orgId),
            eq(notificationDeliveries.propertyId, input.propertyId),
            gte(notificationDeliveries.createdAt, new Date(input.from)),
            lt(notificationDeliveries.createdAt, new Date(input.to)),
          ),
        )
        .orderBy(desc(notificationDeliveries.createdAt));
      return {
        items: rows.map(
          ({
            id,
            propertyId,
            contactId,
            channel,
            kind,
            recipient,
            status,
            attempts,
            lastError,
            createdAt,
            updatedAt,
          }) => ({
            id,
            propertyId,
            contactId,
            channel,
            kind,
            recipient,
            status,
            attempts,
            lastError,
            createdAt: createdAt.toISOString(),
            updatedAt: updatedAt.toISOString(),
          }),
        ),
      };
    },
  }),
  defineOperation({
    id: "notification-contact.test",
    propertyScope: "handler",
    summary: "Queue a test; hosted emergency email requires recipient confirmation",
    risk: "write",
    idempotencyKey: "optional",
    strictInput: true,
    http: {
      method: "post",
      path: "/notification-contacts/{id}/test",
      tags: ["notifications"],
      params: IdParam,
      body: propertyParam,
      status: 202,
    },
    output: z.object({ deliveryId: z.uuid(), status: z.enum(["pending", "not_configured"]) }),
    handler: async (ctx, input) => {
      const property = await requireProperty(ctx, input.propertyId);
      const target = await requireContact(ctx, input.id);
      if (target.propertyId !== null && target.propertyId !== property.id)
        throw notFound("notification contact");
      const status = transportConfigured(ctx.config)
        ? ("pending" as const)
        : ("not_configured" as const);
      const [row] = await ctx.db
        .insert(notificationDeliveries)
        .values({
          orgId: ctx.actor.orgId,
          propertyId: property.id,
          sourceKey: `test:${randomUUID()}`,
          contactId: target.id,
          recipient: target.email,
          kind: "test",
          status,
          lastError: status === "not_configured" ? "Email transport is not configured" : null,
          subject: `Test notification for ${property.name}`,
          text: `This is a test notification for ${property.name}.`,
          html: `<p>This is a test notification.</p>`,
        })
        .returning();
      if (!row) throw new Error("Test notification creation failed");
      return { deliveryId: row.id, status };
    },
  }),
];
