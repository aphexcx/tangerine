import { notFound } from "../../http/errors.js";
import { cursorFromQuery, pageQuery } from "../../http/pagination.js";
import {
  CreateWebhookEndpoint,
  IdParam,
  invalidReference,
  listOf,
  UpdateWebhookEndpoint,
  WebhookDeliveryListQuery,
  WebhookDeliverySchema,
  WebhookEndpointCreatedSchema,
  WebhookEndpointSchema,
} from "../../http/schemas.js";
import { webhookDeliveryToJson, webhookEndpointToJson } from "../../storage/serialize.js";
import {
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  listWebhookDeliveries,
  listWebhookEndpoints,
  updateWebhookEndpoint,
} from "../../storage/webhooks.js";
import { webhookUrlProblem } from "../../webhooks/url-policy.js";
import { defineOperation, type Operation } from "../types.js";

const WebhookEndpointList = listOf(WebhookEndpointSchema, "WebhookEndpointList");
const WebhookDeliveryList = listOf(WebhookDeliverySchema, "WebhookDeliveryList");

export const webhookOperations: Operation[] = [
  defineOperation({
    id: "webhook.create",
    propertyScope: "refused",
    summary: "Subscribe an endpoint to events",
    risk: "write",
    http: {
      method: "post",
      path: "/webhook-endpoints",
      tags: ["webhooks"],
      body: CreateWebhookEndpoint,
      status: 201,
      description: "Endpoint created. `secret` is returned only in this response.",
      errors: [401, 422],
    },
    output: WebhookEndpointCreatedSchema,
    handler: async (ctx, input) => {
      const problem = webhookUrlProblem(input.url, {
        httpsOnly: ctx.config.NODE_ENV === "production",
      });
      if (problem) throw invalidReference("url", problem);
      const row = await createWebhookEndpoint(ctx.db, ctx.actor.orgId, input);
      const host = new URL(row.url).host;
      ctx.log.info(
        { orgId: ctx.actor.orgId, endpointId: row.id, host, events: row.events },
        "webhook endpoint created",
      );
      return { ...webhookEndpointToJson(row), secret: row.secret };
    },
  }),

  defineOperation({
    id: "webhook.list",
    propertyScope: "refused",
    summary: "List webhook endpoints without their secrets",
    risk: "read",
    http: {
      method: "get",
      path: "/webhook-endpoints",
      tags: ["webhooks"],
      query: pageQuery,
      description: "Endpoints without secrets, newest first",
      errors: [400, 401, 422],
    },
    output: WebhookEndpointList,
    handler: async (ctx, input) => {
      const { items, nextCursor } = await listWebhookEndpoints(ctx.db, ctx.actor.orgId, {
        limit: input.limit,
        cursor: cursorFromQuery(input.cursor),
      });
      return { items: items.map(webhookEndpointToJson), nextCursor };
    },
  }),

  defineOperation({
    id: "webhook.update",
    propertyScope: "refused",
    summary: "Pause, resume or repoint an endpoint",
    risk: "write",
    http: {
      method: "patch",
      path: "/webhook-endpoints/{id}",
      tags: ["webhooks"],
      params: IdParam,
      body: UpdateWebhookEndpoint,
      description:
        "The updated endpoint. `active: false` pauses its deliveries; `true` resumes them.",
      errors: [401, 404, 422],
    },
    validate: UpdateWebhookEndpoint,
    output: WebhookEndpointSchema,
    handler: async (ctx, input) => {
      const { id, ...body } = input;
      if (body.url !== undefined) {
        const problem = webhookUrlProblem(body.url, {
          httpsOnly: ctx.config.NODE_ENV === "production",
        });
        if (problem) throw invalidReference("url", problem);
      }
      const row = await updateWebhookEndpoint(ctx.db, ctx.actor.orgId, id, body);
      if (!row) throw notFound("webhook endpoint");
      ctx.log.info(
        { orgId: ctx.actor.orgId, endpointId: id, fields: Object.keys(body), active: row.active },
        "webhook endpoint updated",
      );
      return webhookEndpointToJson(row);
    },
  }),

  defineOperation({
    id: "webhook.delete",
    propertyScope: "refused",
    summary: "Delete an endpoint and its delivery history",
    risk: "destructive",
    http: {
      method: "delete",
      path: "/webhook-endpoints/{id}",
      tags: ["webhooks"],
      params: IdParam,
      status: 204,
      empty: true,
      description: "Deleted along with its delivery history",
      errors: [401, 404, 422],
    },
    handler: async (ctx, input) => {
      const deleted = await deleteWebhookEndpoint(ctx.db, ctx.actor.orgId, input.id);
      if (!deleted) throw notFound("webhook endpoint");
      ctx.log.info({ orgId: ctx.actor.orgId, endpointId: input.id }, "webhook endpoint deleted");
      return null;
    },
    plan: async (ctx, input) => {
      const { items } = await listWebhookEndpoints(ctx.db, ctx.actor.orgId, { limit: 200 });
      const endpoint = items.find((row) => row.id === input.id);
      if (!endpoint) throw notFound("webhook endpoint");
      return {
        endpoint: { id: endpoint.id, url: endpoint.url, events: endpoint.events },
        deletes: "the endpoint and every delivery recorded for it",
      };
    },
  }),

  defineOperation({
    id: "webhook.deliveries",
    propertyScope: "refused",
    summary: "List webhook deliveries with their payloads",
    risk: "read",
    http: {
      method: "get",
      path: "/webhook-deliveries",
      tags: ["webhooks"],
      query: pageQuery.extend(WebhookDeliveryListQuery.shape),
      description: "Deliveries with payloads, newest first",
      errors: [400, 401, 422],
    },
    output: WebhookDeliveryList,
    handler: async (ctx, input) => {
      const { items, nextCursor } = await listWebhookDeliveries(ctx.db, ctx.actor.orgId, {
        limit: input.limit,
        cursor: cursorFromQuery(input.cursor),
        endpointId: input.endpointId,
        status: input.status,
      });
      return { items: items.map(webhookDeliveryToJson), nextCursor };
    },
  }),
];
