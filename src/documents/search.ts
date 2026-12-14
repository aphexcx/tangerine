import { type SQL, sql } from "drizzle-orm";
import type { StorageDb } from "../db/client.js";
import type { DocumentKind } from "../db/schema.js";

export type SearchHit = {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  documentKind: DocumentKind;
  propertyId: string | null;
  content: string;
  rank: number;
};

export type SearchScope = {
  orgId: string;
  propertyId?: string | null;
  allowedPropertyIds?: readonly string[];
  kinds?: DocumentKind[];
  publicOnly?: boolean;
  publicDocumentIds?: readonly string[];
  requestedDocumentIds?: readonly string[];
};

/** One row of the search query, in column order: SQLite rows come back positionally. */
type SearchRow = [
  chunkId: string,
  documentId: string,
  documentTitle: string,
  documentKind: DocumentKind,
  propertyId: string | null,
  content: string,
  score: number,
];

/**
 * English stopwords, the same set Postgres' `english` text-search configuration dropped. Without
 * them an ORed query is mostly noise: "no heat in unit" would match every chunk containing "in",
 * and bm25 gives that a healthy score precisely when nothing relevant matched.
 */
const STOPWORDS = new Set([
  "a",
  "about",
  "above",
  "after",
  "again",
  "against",
  "all",
  "am",
  "an",
  "and",
  "any",
  "are",
  "as",
  "at",
  "be",
  "because",
  "been",
  "before",
  "being",
  "below",
  "between",
  "both",
  "but",
  "by",
  "can",
  "did",
  "do",
  "does",
  "doing",
  "don",
  "down",
  "during",
  "each",
  "few",
  "for",
  "from",
  "further",
  "had",
  "has",
  "have",
  "having",
  "he",
  "her",
  "here",
  "hers",
  "herself",
  "him",
  "himself",
  "his",
  "how",
  "i",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "itself",
  "just",
  "me",
  "more",
  "most",
  "my",
  "myself",
  "no",
  "nor",
  "not",
  "now",
  "of",
  "off",
  "on",
  "once",
  "only",
  "or",
  "other",
  "our",
  "ours",
  "ourselves",
  "out",
  "over",
  "own",
  "s",
  "same",
  "she",
  "should",
  "so",
  "some",
  "such",
  "t",
  "than",
  "that",
  "the",
  "their",
  "theirs",
  "them",
  "themselves",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "to",
  "too",
  "under",
  "until",
  "up",
  "very",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "whom",
  "why",
  "will",
  "with",
  "you",
  "your",
  "yours",
  "yourself",
  "yourselves",
]);

const PREFIX_FROM = 4;

/**
 * The FTS5 match expression for model-written free text.
 *
 * The text is untrusted: FTS5's own grammar gives `-`, `:`, `(`, `*` and `NEAR` meaning, so a
 * query like "water heater: leak" or "pilot (light" is a syntax error rather than a search. Every
 * term is reduced to letters and digits and quoted, which turns those characters into plain
 * text. Terms are ORed because ANDing them returns nothing when the caller mentions one word the
 * document does not, and bm25 then ranks the chunks that matched more of them.
 *
 * Terms of four characters or more are searched as prefixes. The index tokenizes, so a quoted
 * term only matches a whole token: "heat" would otherwise miss a document that says "heater",
 * which is exactly the word a caller uses. The case of the term is left alone because the
 * tokenizer folds it, and lowercasing first would split some scripts (İ expands to i + a mark).
 */
export function matchExpression(query: string): string | null {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const term of query.split(/[^\p{L}\p{N}]+/u)) {
    if (term.length < 2) continue;
    const key = term.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
    if (STOPWORDS.has(key) || seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length === 12) break;
  }
  if (terms.length === 0) return null;
  return terms
    .map((term) => (term.length >= PREFIX_FROM ? `"${term}"*` : `"${term}"`))
    .join(" OR ");
}

/**
 * Full-text search over document chunks, scoped per `SearchScope.propertyId`.
 *
 * The FTS5 table is external-content over `document_chunks.content`, so the index holds no copy
 * of the text and the triggers in migration 0001 keep it in step. `bm25()` returns a negative
 * score where more negative is better, so the query orders ascending and `rank` is exposed as
 * `-bm25`: the API's "higher is better" contract, the same one `ts_rank` gave it.
 */
export async function searchDocuments(
  db: StorageDb,
  scope: SearchScope,
  query: string,
  limit = 6,
): Promise<SearchHit[]> {
  const match = matchExpression(query);
  if (!match) return [];
  const conditions: SQL[] = [sql`c.org_id = ${scope.orgId}`];
  if (scope.publicOnly) conditions.push(sql`d.is_public = 1`);
  if (scope.requestedDocumentIds && !scope.publicDocumentIds) return [];
  if (scope.publicDocumentIds) {
    if (!scope.propertyId) return [];
    conditions.push(
      sql`exists (select 1 from properties p where p.id = ${scope.propertyId} and p.org_id = ${scope.orgId})`,
    );
    conditions.push(sql`d.org_id = ${scope.orgId}`);
    conditions.push(sql`d.is_public = 1`);
    conditions.push(sql`(d.property_id = ${scope.propertyId} or d.property_id is null)`);
    conditions.push(sql`c.property_id is d.property_id`);
    conditions.push(
      scope.publicDocumentIds.length
        ? sql`(d.property_id is null or d.id in (${sql.join(
            scope.publicDocumentIds.map((id) => sql`${id}`),
            sql`, `,
          )}))`
        : sql`d.property_id is null`,
    );
    if (scope.requestedDocumentIds) {
      if (scope.requestedDocumentIds.length === 0) return [];
      conditions.push(
        sql`d.id in (${sql.join(
          scope.requestedDocumentIds.map((id) => sql`${id}`),
          sql`, `,
        )})`,
      );
    }
  }
  if (scope.allowedPropertyIds) {
    if (scope.allowedPropertyIds.length === 0) return [];
    const allowed = sql.join(
      scope.allowedPropertyIds.map((id) => sql`${id}`),
      sql`, `,
    );
    conditions.push(
      sql`(c.property_id is null or c.property_id in (${allowed})) and (d.property_id is null or d.property_id in (${allowed}))`,
    );
  }
  if (scope.propertyId === null) {
    conditions.push(sql`c.property_id is null`);
  } else if (scope.propertyId !== undefined) {
    conditions.push(sql`(c.property_id = ${scope.propertyId} or c.property_id is null)`);
  }
  if (scope.kinds) {
    conditions.push(
      sql`d.kind in (${sql.join(
        scope.kinds.map((kind) => sql`${kind}`),
        sql`, `,
      )})`,
    );
  }

  const rows = await db.values<SearchRow>(sql`
    select c.id, c.document_id, d.title, d.kind, c.property_id, c.content,
      bm25(document_chunks_fts) as score
    from document_chunks_fts
    join document_chunks c on c.chunk_no = document_chunks_fts.rowid
    join documents d on d.id = c.document_id
    where document_chunks_fts match ${match}
      and ${sql.join(conditions, sql` and `)}
    order by score, c.document_id, c.ord
    limit ${limit}`);

  return rows.map(
    ([chunkId, documentId, documentTitle, documentKind, propertyId, content, score]) => ({
      chunkId,
      documentId,
      documentTitle,
      documentKind,
      propertyId,
      content,
      rank: -Number(score),
    }),
  );
}
