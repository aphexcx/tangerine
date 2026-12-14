import { sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { LEAD_NAME_MAX_LENGTH, leadNameKey, leadNameKeySql } from "../../src/db/lead-name.js";
import { leads } from "../../src/db/schema.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const alphabet = [
  " ",
  " ",
  "\t",
  "\n",
  "\r",
  "A",
  "a",
  "Z",
  "z",
  "É",
  "é",
  "ß",
  "İ",
  "ı",
  "\u00a0",
  "\ud800",
  "\udc00",
  "\ud83d\ude00",
  "-",
  "'",
];

function names(): string[] {
  let seed = 7;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed;
  };
  const random = Array.from({ length: 400 }, () =>
    Array.from({ length: next() % 12 }, () => alphabet[next() % alphabet.length]).join(""),
  );
  return [
    "Ana Lee",
    "  ana   LEE ",
    "ana\tlee",
    "Ana\r\nLee",
    "AnaLee",
    "Émile",
    "émile",
    "Ana\u00a0Lee",
    `A${" ".repeat(LEAD_NAME_MAX_LENGTH - 2)}b`,
    `a${"\t".repeat(LEAD_NAME_MAX_LENGTH - 2)}B`,
    ...random,
  ];
}

describe("lead name key", () => {
  it("is the same in code and in SQL", async () => {
    for (const name of names()) {
      const [row] = await db.values<[string]>(sql`select ${leadNameKeySql(sql`${name}`)}`);
      expect(row?.[0], JSON.stringify(name)).toBe(leadNameKey(name));
    }
  });

  it("collides in the open lead index exactly when the code calls two names equal", async () => {
    const org = await seedOrg(db);
    const sample = names()
      .filter((name) => name.trim().length > 0)
      .slice(0, 60);
    for (const [index, first] of sample.entries()) {
      for (const second of sample.slice(index, index + 6)) {
        const phone = "+15550007777";
        await db.delete(leads);
        await db
          .insert(leads)
          .values({ orgId: org.orgId, propertyId: org.propertyId, name: first, phone });
        const inserted = db
          .insert(leads)
          .values({ orgId: org.orgId, propertyId: org.propertyId, name: second, phone });
        if (leadNameKey(first) === leadNameKey(second))
          await expect(inserted, JSON.stringify([first, second])).rejects.toThrow();
        else await expect(inserted, JSON.stringify([first, second])).resolves.toBeDefined();
      }
    }
  });
});
