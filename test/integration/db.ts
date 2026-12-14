import { sql } from "drizzle-orm";
import { createDb, type Db } from "../../src/db/client.js";
import { apiKeys, organizations, properties } from "../../src/db/schema.js";
import { generateApiKey } from "../../src/http/auth.js";

export const TEST_DATABASE_PATH =
  process.env.TANGERINE_DB_PATH_TEST ?? process.env.TANGERINE_DB_PATH ?? ":memory:";

export function testDb() {
  return createDb(TEST_DATABASE_PATH);
}

export async function truncateAll(db: Db): Promise<void> {
  // FTS5 keeps its index in shadow tables (`<vtable>_data`, `_idx`, ...) that reject direct
  // writes; deleting the rows they index is what empties them, through the sync triggers.
  const virtual = await db.values<[string]>(sql`
    select name from sqlite_master where type = 'table' and sql like 'CREATE VIRTUAL TABLE%'
  `);
  const shadowPrefixes = virtual.map(([name = ""]) => `${name}_`);
  const tables = await db
    .values<[string]>(sql`
    select name from sqlite_master
    where type = 'table' and name not like 'sqlite_%' and name <> '__drizzle_migrations'
  `)
    .then((rows) =>
      rows.filter(([name = ""]) => !shadowPrefixes.some((prefix) => name.startsWith(prefix))),
    );
  if (tables.length === 0) return;
  await db.run(sql.raw("pragma foreign_keys = off"));
  try {
    for (const [name = ""] of tables) {
      await db.run(sql.raw(`delete from "${name.replace(/"/g, '""')}"`));
    }
  } finally {
    await db.run(sql.raw("pragma foreign_keys = on"));
  }
}

export async function seedOrg(
  db: Db,
  opts: { phoneNumber?: string | null; name?: string } = {},
): Promise<{ orgId: string; apiKey: string; propertyId: string }> {
  const [org] = await db
    .insert(organizations)
    .values({ name: opts.name ?? "Test PM Co" })
    .returning();
  if (!org) throw new Error("no org");
  const key = generateApiKey();
  await db.insert(apiKeys).values({
    orgId: org.id,
    name: "test",
    prefix: key.prefix,
    keyHash: key.keyHash,
    scopes: ["read", "write", "admin"],
  });
  const [property] = await db
    .insert(properties)
    .values({
      orgId: org.id,
      name: "Maple Court",
      address: "100 Maple St",
      phoneNumber: opts.phoneNumber === undefined ? "+15550001000" : opts.phoneNumber,
      emergencyContactPhone: "+15550009999",
      notes: "Office hours 9-5 Mon-Fri. After-hours emergencies: call the emergency line.",
    })
    .returning();
  if (!property) throw new Error("no property");
  return { orgId: org.id, apiKey: key.key, propertyId: property.id };
}
