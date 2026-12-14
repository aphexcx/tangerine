import { and, eq } from "drizzle-orm";
import type { StorageDb } from "../db/client.js";
import { type Document, type DocumentKind, documentChunks, documents } from "../db/schema.js";
import { chunkText } from "./chunk.js";

export type DocumentInput = {
  orgId: string;
  propertyId: string | null;
  title: string;
  kind: DocumentKind;
  content: string;
};

export async function createDocument(db: StorageDb, input: DocumentInput): Promise<Document> {
  const [doc] = await db.insert(documents).values(input).returning();
  if (!doc) throw new Error("insert returned no row");
  await insertChunks(db, doc);
  return doc;
}

export async function updateDocument(
  db: StorageDb,
  orgId: string,
  id: string,
  patch: Partial<Omit<DocumentInput, "orgId">>,
): Promise<Document | null> {
  const [existing] = await db.select().from(documents).where(eq(documents.id, id));
  if (!existing || existing.orgId !== orgId) return null;
  const [doc] = await db
    .update(documents)
    .set({ ...patch, isPublic: false })
    .where(eq(documents.id, id))
    .returning();
  if (!doc) return null;
  await db.delete(documentChunks).where(eq(documentChunks.documentId, id));
  await insertChunks(db, doc);
  return doc;
}

export async function deleteDocument(db: StorageDb, orgId: string, id: string): Promise<boolean> {
  const deleted = await db
    .delete(documents)
    .where(and(eq(documents.id, id), eq(documents.orgId, orgId)))
    .returning({ id: documents.id });
  return deleted.length === 1;
}

async function insertChunks(tx: StorageDb, doc: Document) {
  const pieces = chunkText(doc.content);
  if (pieces.length === 0) return;
  await tx.insert(documentChunks).values(
    pieces.map((content, ord) => ({
      documentId: doc.id,
      orgId: doc.orgId,
      propertyId: doc.propertyId,
      ord,
      content,
    })),
  );
}
