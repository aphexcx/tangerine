import { and, eq, sql } from "drizzle-orm";
import type { StorageDb } from "../db/client.js";
import { listings, propertyFacts } from "../db/schema.js";
import { FactsInput, ListingInput } from "./schemas.js";

export async function getFacts(db: StorageDb, propertyId: string) {
  const [row] = await db
    .select()
    .from(propertyFacts)
    .where(eq(propertyFacts.propertyId, propertyId));
  if (!row) return { status: "missing" as const, facts: null, freshnessDays: 7, updatedAt: null };
  const facts = FactsInput.parse(row.data);
  return {
    status: "current" as const,
    facts,
    freshnessDays: facts.freshnessDays,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const LISTINGS_RETURNED = 5;

export async function searchListings(
  db: StorageDb,
  propertyId: string,
  input: {
    bedrooms: number | null;
    maxRent: number | null;
    moveInDate: string | null;
  },
  now = new Date(),
  timezone = "America/New_York",
  limit = LISTINGS_RETURNED,
) {
  const result = await getFacts(db, propertyId);
  const facts = result.facts;
  const cutoff = new Date(now.getTime() - result.freshnessDays * 86_400_000);
  const rows = await db
    .select()
    .from(listings)
    .where(
      and(
        eq(listings.propertyId, propertyId),
        sql`json_extract(${listings.data}, '$.status') = 'available'`,
        sql`json_extract(${listings.data}, '$.availableCount') > 0`,
        input.bedrooms === null
          ? undefined
          : sql`json_extract(${listings.data}, '$.bedrooms') = ${input.bedrooms}`,
        input.maxRent === null
          ? undefined
          : sql`json_extract(${listings.data}, '$.rentMin') <= ${input.maxRent}`,
        input.moveInDate === null
          ? undefined
          : sql`(json_extract(${listings.data}, '$.availableDate') is null or json_extract(${listings.data}, '$.availableDate') <= ${input.moveInDate})`,
      ),
    )
    .orderBy(sql`${listings.confirmedAt} desc`, listings.id)
    .limit(limit + 1);
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const fresh = rows
    .filter((row) => row.confirmedAt >= cutoff)
    .slice(0, limit)
    .map((row) => {
      const data = ListingInput.parse(row.data);
      return {
        ...data,
        id: row.id,
        unitId: row.unitId,
        special: data.special && data.special.endsOn >= today ? data.special : null,
        updatedAt: row.updatedAt.toISOString(),
        confirmedAt: row.confirmedAt.toISOString(),
      };
    });
  return {
    status: fresh.length ? "matches" : rows.length ? "stale" : "no_matches",
    listings: fresh,
    mandatoryFees: facts?.fees.filter((fee) => fee.mandatory) ?? null,
    applicationFee: facts?.applicationFee ?? null,
    factsStatus: result.status,
    factsUpdatedAt: result.updatedAt,
  };
}
