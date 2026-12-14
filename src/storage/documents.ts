import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { type Document, documents, properties } from "../db/schema.js";
import type { Cursor } from "../http/pagination.js";
import { cursorCondition, cursorOrder, page } from "../http/pagination.js";
import type { Page, StorageDb } from "./types.js";

export type DocumentSummary = Omit<Document, "content">;

export type DocumentListQuery = {
  limit: number;
  cursor?: Cursor | null;
  propertyId?: string | undefined;
  allowedPropertyIds?: readonly string[] | undefined;
};

const summaryColumns = {
  id: documents.id,
  orgId: documents.orgId,
  propertyId: documents.propertyId,
  title: documents.title,
  kind: documents.kind,
  isPublic: documents.isPublic,
  createdAt: documents.createdAt,
  updatedAt: documents.updatedAt,
};

export async function listDocuments(
  db: StorageDb,
  orgId: string,
  query: DocumentListQuery,
): Promise<Page<DocumentSummary>> {
  const rows = await db
    .select(summaryColumns)
    .from(documents)
    .where(
      and(
        eq(documents.orgId, orgId),
        query.propertyId ? eq(documents.propertyId, query.propertyId) : undefined,
        query.allowedPropertyIds
          ? query.allowedPropertyIds.length === 0
            ? sql`0`
            : or(
                isNull(documents.propertyId),
                inArray(documents.propertyId, [...query.allowedPropertyIds]),
              )
          : undefined,
        query.cursor ? cursorCondition(documents, query.cursor) : undefined,
      ),
    )
    .orderBy(...cursorOrder(documents))
    .limit(query.limit + 1);
  return page(rows, query.limit);
}

export async function findDocument(
  db: StorageDb,
  orgId: string,
  id: string,
): Promise<Document | null> {
  const [row] = await db
    .select()
    .from(documents)
    .where(and(eq(documents.id, id), eq(documents.orgId, orgId)));
  return row ?? null;
}

export async function listSelectableCollectionIds(
  db: StorageDb,
  orgId: string,
  propertyId: string,
): Promise<Set<string>> {
  const rows = await db
    .select({ id: documents.id })
    .from(documents)
    .innerJoin(properties, and(eq(properties.id, propertyId), eq(properties.orgId, orgId)))
    .where(
      and(
        eq(documents.orgId, orgId),
        or(eq(documents.propertyId, propertyId), isNull(documents.propertyId)),
        eq(documents.isPublic, true),
      ),
    );
  return new Set(rows.map((row) => row.id));
}

export async function listCompanyWidePublicDocumentIds(
  db: StorageDb,
  orgId: string,
): Promise<Set<string>> {
  const rows = await db
    .select({ id: documents.id })
    .from(documents)
    .where(
      and(eq(documents.orgId, orgId), isNull(documents.propertyId), eq(documents.isPublic, true)),
    );
  return new Set(rows.map((row) => row.id));
}
