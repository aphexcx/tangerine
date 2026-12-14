import { and, eq } from "drizzle-orm";
import { type AuditEntry, type AuditOutcome, auditLog } from "../db/schema.js";
import type { Cursor } from "../http/pagination.js";
import { cursorCondition, cursorOrder, page } from "../http/pagination.js";
import type { Page, StorageDb } from "./types.js";

export type AuditListQuery = {
  limit: number;
  cursor?: Cursor | null;
  operationId?: string | undefined;
  keyId?: string | undefined;
  outcome?: AuditOutcome | undefined;
};

export async function listAuditEntries(
  db: StorageDb,
  orgId: string,
  query: AuditListQuery,
): Promise<Page<AuditEntry>> {
  const rows = await db
    .select()
    .from(auditLog)
    .where(
      and(
        eq(auditLog.orgId, orgId),
        query.operationId ? eq(auditLog.operationId, query.operationId) : undefined,
        query.keyId ? eq(auditLog.keyId, query.keyId) : undefined,
        query.outcome ? eq(auditLog.outcome, query.outcome) : undefined,
        query.cursor ? cursorCondition(auditLog, query.cursor) : undefined,
      ),
    )
    .orderBy(...cursorOrder(auditLog))
    .limit(query.limit + 1);
  return page(rows, query.limit);
}
