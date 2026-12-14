import { type AnyColumn, desc, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { badRequest } from "./errors.js";

export type Cursor = { createdAt: Date; id: string };

export type Page<T> = { items: T[]; nextCursor: string | null };

type CursorColumns = { createdAt: AnyColumn; id: AnyColumn };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().min(1).optional(),
});

export type PageQuery = z.infer<typeof pageQuery>;

export function parseCursor(cursor?: string): Cursor | null {
  if (!cursor) return null;
  const bytes = Buffer.from(cursor, "base64url");
  if (bytes.toString("base64url") !== cursor) return null;
  const decoded = bytes.toString("utf8");
  const sep = decoded.indexOf("|");
  if (sep <= 0) return null;
  const iso = decoded.slice(0, sep);
  const id = decoded.slice(sep + 1);
  if (!UUID.test(id)) return null;
  const createdAt = new Date(iso);
  if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== iso) return null;
  return { createdAt, id };
}

export function encodeCursor(row: Cursor): string {
  return Buffer.from(`${row.createdAt.toISOString()}|${row.id}`, "utf8").toString("base64url");
}

export function cursorFromQuery(raw: string | undefined): Cursor | null {
  if (raw === undefined) return null;
  const cursor = parseCursor(raw);
  if (!cursor) throw badRequest("invalid cursor");
  return cursor;
}

export function page<T extends Cursor>(rows: T[], limit: number): Page<T> {
  if (rows.length <= limit) return { items: rows, nextCursor: null };
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items, nextCursor: last ? encodeCursor(last) : null };
}

export function cursorCondition(cols: CursorColumns, cursor: Cursor): SQL {
  return sql`(${cols.createdAt}, ${cols.id}) < (${cursor.createdAt.getTime()}, ${cursor.id})`;
}

export function cursorOrder(cols: CursorColumns): SQL[] {
  return [desc(cols.createdAt), desc(cols.id)];
}
