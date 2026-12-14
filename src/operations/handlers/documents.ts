import { z } from "@hono/zod-openapi";
import { and, eq } from "drizzle-orm";
import { documents } from "../../db/schema.js";
import { createDocument, deleteDocument, updateDocument } from "../../documents/ingest.js";
import { searchDocuments } from "../../documents/search.js";
import { forbidden, notFound } from "../../http/errors.js";
import { cursorFromQuery, pageQuery } from "../../http/pagination.js";
import {
  DocumentInputSchema,
  DocumentListQuery,
  DocumentSchema,
  DocumentSearchRequest,
  DocumentSearchResponse,
  DocumentSummarySchema,
  IdParam,
  invalidReference,
  listOf,
} from "../../http/schemas.js";
import {
  findDocument,
  listCompanyWidePublicDocumentIds,
  listDocuments,
  listSelectableCollectionIds,
} from "../../storage/documents.js";
import { findOrgProperty } from "../../storage/properties.js";
import { documentSummaryToJson, documentToJson } from "../../storage/serialize.js";
import { defineOperation, type Operation } from "../types.js";

const DocumentList = listOf(DocumentSummarySchema, "DocumentList");

export const documentOperations: Operation[] = [
  defineOperation({
    id: "document.collections",
    propertyScope: "handler",
    summary: "List public document collections selectable for a property",
    risk: "read",
    http: {
      method: "get",
      path: "/properties/{propertyId}/document-collections",
      tags: ["documents"],
      params: z.object({ propertyId: z.uuid() }),
      description:
        "alwaysIncludedCollectionIds is a subset of collectionIds. Treat a missing field as none when using an older server.",
      errors: [401, 403, 404, 422],
    },
    output: z.object({
      collectionIds: z.array(z.uuid()),
      alwaysIncludedCollectionIds: z.array(z.uuid()),
    }),
    handler: async (ctx, input) => {
      assertScope(ctx.actor.propertyIds, input.propertyId);
      if (!(await findOrgProperty(ctx.db, ctx.actor.orgId, input.propertyId)))
        throw notFound("property");
      const selectable = await listSelectableCollectionIds(
        ctx.db,
        ctx.actor.orgId,
        input.propertyId,
      );
      const alwaysIncluded = await listCompanyWidePublicDocumentIds(ctx.db, ctx.actor.orgId);
      return {
        collectionIds: [...selectable],
        alwaysIncludedCollectionIds: [...alwaysIncluded].filter((id) => selectable.has(id)),
      };
    },
  }),
  defineOperation({
    id: "document.visibility",
    propertyScope: "handler",
    summary: "Set a document's public visibility",
    risk: "write",
    http: {
      method: "put",
      path: "/documents/{id}/visibility",
      tags: ["documents"],
      params: IdParam,
      body: z.strictObject({ isPublic: z.boolean() }),
      description:
        "Public documents may be shared with callers. Review their content and do not include resident-specific information.",
      errors: [401, 403, 404, 422],
    },
    output: z.object({ id: z.uuid(), isPublic: z.boolean() }),
    handler: async (ctx, input) => {
      const row = await findDocument(ctx.db, ctx.actor.orgId, input.id);
      if (!row) throw notFound("document");
      assertScope(ctx.actor.propertyIds, row.propertyId);
      await ctx.db
        .update(documents)
        .set({ isPublic: input.isPublic, updatedAt: new Date() })
        .where(and(eq(documents.id, input.id), eq(documents.orgId, ctx.actor.orgId)));
      return { id: input.id, isPublic: input.isPublic };
    },
  }),
  defineOperation({
    id: "document.create",
    propertyScope: "handler",
    summary: "Create a document and index it",
    risk: "write",
    http: {
      method: "post",
      path: "/documents",
      tags: ["documents"],
      body: DocumentInputSchema,
      status: 201,
      description: "Document created and indexed",
      errors: [401, 422],
    },
    output: DocumentSchema,
    handler: async (ctx, input) => {
      assertScope(ctx.actor.propertyIds, input.propertyId);
      if (input.propertyId) await assertProperty(ctx.db, ctx.actor.orgId, input.propertyId);
      const row = await createDocument(ctx.db, { ...input, orgId: ctx.actor.orgId });
      ctx.log.info(
        { orgId: ctx.actor.orgId, documentId: row.id, propertyId: row.propertyId, kind: row.kind },
        "document created",
      );
      return documentToJson(row);
    },
  }),

  defineOperation({
    id: "document.list",
    propertyScope: "handler",
    summary: "List documents without their content",
    risk: "read",
    http: {
      method: "get",
      path: "/documents",
      tags: ["documents"],
      query: pageQuery.extend(DocumentListQuery.shape),
      description: "Documents without content, newest first",
      errors: [400, 401, 422],
    },
    output: DocumentList,
    handler: async (ctx, input) => {
      if (input.propertyId !== undefined) assertScope(ctx.actor.propertyIds, input.propertyId);
      const { items, nextCursor } = await listDocuments(ctx.db, ctx.actor.orgId, {
        limit: input.limit,
        cursor: cursorFromQuery(input.cursor),
        propertyId: input.propertyId,
        allowedPropertyIds: ctx.actor.propertyIds ?? undefined,
      });
      return { items: items.map(documentSummaryToJson), nextCursor };
    },
  }),

  defineOperation({
    id: "document.search",
    propertyScope: "handler",
    summary: "Search indexed document chunks",
    risk: "read",
    http: {
      method: "post",
      path: "/documents/search",
      tags: ["documents"],
      body: DocumentSearchRequest,
      description: "Matching chunks, best first",
      errors: [401, 422],
    },
    output: DocumentSearchResponse,
    handler: async (ctx, input) => {
      if (input.propertyId !== undefined) assertScope(ctx.actor.propertyIds, input.propertyId);
      const hits = await searchDocuments(
        ctx.db,
        {
          orgId: ctx.actor.orgId,
          ...(input.propertyId ? { propertyId: input.propertyId } : {}),
          ...(ctx.actor.propertyIds === null ? {} : { allowedPropertyIds: ctx.actor.propertyIds }),
        },
        input.query,
      );
      return { hits };
    },
  }),

  defineOperation({
    id: "document.get",
    propertyScope: "handler",
    summary: "Read one document with its content",
    risk: "read",
    http: {
      method: "get",
      path: "/documents/{id}",
      tags: ["documents"],
      params: IdParam,
      description: "The document with content",
      errors: [401, 404, 422],
    },
    output: DocumentSchema,
    handler: async (ctx, input) => {
      const row = await findDocument(ctx.db, ctx.actor.orgId, input.id);
      if (!row) throw notFound("document");
      if (row.propertyId !== null || ctx.actor.propertyIds?.length === 0)
        assertScope(ctx.actor.propertyIds, row.propertyId);
      return documentToJson(row);
    },
  }),

  defineOperation({
    id: "document.update",
    propertyScope: "handler",
    summary: "Replace a document's content and metadata",
    risk: "write",
    http: {
      method: "put",
      path: "/documents/{id}",
      tags: ["documents"],
      params: IdParam,
      body: DocumentInputSchema,
      description: "The replaced document, re-indexed",
      errors: [401, 404, 422],
    },
    output: DocumentSchema,
    handler: async (ctx, input) => {
      const { id, ...body } = input;
      const existing = await findDocument(ctx.db, ctx.actor.orgId, id);
      if (!existing) throw notFound("document");
      assertScope(ctx.actor.propertyIds, existing.propertyId);
      if (body.propertyId !== undefined) assertScope(ctx.actor.propertyIds, body.propertyId);
      if (body.propertyId) await assertProperty(ctx.db, ctx.actor.orgId, body.propertyId);
      const row = await updateDocument(ctx.db, ctx.actor.orgId, id, body);
      if (!row) throw notFound("document");
      ctx.log.info({ orgId: ctx.actor.orgId, documentId: id }, "document replaced");
      return documentToJson(row);
    },
  }),

  defineOperation({
    id: "document.delete",
    propertyScope: "handler",
    summary: "Delete a document and its search index chunks",
    risk: "destructive",
    http: {
      method: "delete",
      path: "/documents/{id}",
      tags: ["documents"],
      params: IdParam,
      status: 204,
      empty: true,
      description: "Deleted along with its search index chunks",
      errors: [401, 404, 422],
    },
    handler: async (ctx, input) => {
      const row = await findDocument(ctx.db, ctx.actor.orgId, input.id);
      if (!row) throw notFound("document");
      assertScope(ctx.actor.propertyIds, row.propertyId);
      const deleted = await deleteDocument(ctx.db, ctx.actor.orgId, input.id);
      if (!deleted) throw notFound("document");
      ctx.log.info({ orgId: ctx.actor.orgId, documentId: input.id }, "document deleted");
      return null;
    },
    plan: async (ctx, input) => {
      const row = await findDocument(ctx.db, ctx.actor.orgId, input.id);
      if (!row) throw notFound("document");
      assertScope(ctx.actor.propertyIds, row.propertyId);
      return {
        document: { id: row.id, title: row.title, kind: row.kind, propertyId: row.propertyId },
        deletes: "the document and its search index chunks",
      };
    },
  }),
];

function assertScope(allowed: readonly string[] | null, propertyId: string | null): void {
  if (allowed !== null && (propertyId === null || !allowed.includes(propertyId))) {
    throw forbidden("API key is not authorized for this property");
  }
}

async function assertProperty(
  db: Parameters<typeof findOrgProperty>[0],
  orgId: string,
  propertyId: string,
): Promise<void> {
  const property = await findOrgProperty(db, orgId, propertyId);
  if (!property) throw invalidReference("propertyId", "property not found in this organization");
}
