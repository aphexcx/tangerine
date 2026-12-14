import { type SQL, type SQLWrapper, sql } from "drizzle-orm";

export const LEAD_NAME_MAX_LENGTH = 200;

const COLLAPSE_PASSES = Math.ceil(Math.log2(LEAD_NAME_MAX_LENGTH));

export function leadNameKey(name: string): string {
  return name
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD")
    .replace(/[\t\n\r ]+/g, " ")
    .replace(/^ | $/g, "")
    .replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export function leadNameKeySql(name: SQLWrapper): SQL {
  let spaced = sql`replace(replace(replace(${name}, char(9), ' '), char(10), ' '), char(13), ' ')`;
  for (let pass = 0; pass < COLLAPSE_PASSES; pass++) spaced = sql`replace(${spaced}, '  ', ' ')`;
  return sql`lower(trim(${spaced}))`;
}
