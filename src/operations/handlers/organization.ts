import { z } from "@hono/zod-openapi";
import { callerRecognitionModes } from "../../db/schema.js";
import { notFound } from "../../http/errors.js";
import { OrganizationSchema, UpdateOrganization } from "../../http/schemas.js";
import {
  createOrganization,
  getOrganization,
  updateOrganization,
} from "../../storage/organizations.js";
import { organizationToJson } from "../../storage/serialize.js";
import { defineOperation, type Operation } from "../types.js";

export const organizationOperations: Operation[] = [
  defineOperation({
    id: "organization.get",
    propertyScope: "refused",
    summary: "Read the organization",
    risk: "read",
    http: {
      method: "get",
      path: "/organization",
      tags: ["Organization"],
      description: "The organization",
      errors: [401],
    },
    output: OrganizationSchema,
    handler: async (ctx) => {
      const row = await getOrganization(ctx.db, ctx.actor.orgId);
      if (!row) throw notFound("organization");
      return organizationToJson(row);
    },
  }),

  defineOperation({
    id: "organization.update",
    propertyScope: "refused",
    summary: "Update organization settings",
    risk: "write",
    http: {
      method: "patch",
      path: "/organization",
      tags: ["Organization"],
      body: UpdateOrganization,
      description: "The updated organization",
      errors: [401, 422],
    },
    validate: UpdateOrganization,
    output: OrganizationSchema,
    handler: async (ctx, input) => {
      const row = await updateOrganization(ctx.db, ctx.actor.orgId, input);
      if (!row) throw notFound("organization");
      ctx.log.info(
        { orgId: ctx.actor.orgId, callerRecognition: row.callerRecognition },
        "organization updated",
      );
      return organizationToJson(row);
    },
  }),

  defineOperation({
    id: "organization.create",
    propertyScope: "refused",
    summary: "Create an organization and its first API key",
    risk: "credential",
    notIdempotent: "credential",
    localOnly: true,
    instanceWide: true,
    cli: ["org", "create"],
    flags: z.object({ name: z.string().trim().min(1) }),
    handler: async (ctx, input) => {
      const { org, apiKey } = await createOrganization(ctx.db, input.name);
      ctx.log.info({ orgId: org.id }, "organization created");
      return { orgId: org.id, apiKey };
    },
  }),

  defineOperation({
    id: "organization.set-caller-recognition",
    propertyScope: "refused",
    summary: "Turn caller-name recognition on or off",
    risk: "write",
    localOnly: true,
    cli: ["org", "set-caller-recognition"],
    flags: z.object({ mode: z.enum(callerRecognitionModes) }),
    handler: async (ctx, input) => {
      const row = await updateOrganization(ctx.db, ctx.actor.orgId, {
        callerRecognition: input.mode,
      });
      if (!row) throw notFound("organization");
      return { orgId: row.id, callerRecognition: row.callerRecognition };
    },
  }),
];
