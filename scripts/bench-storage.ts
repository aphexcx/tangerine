import { performance } from "node:perf_hooks";
import { sql } from "drizzle-orm";
import { CallStore } from "../src/calls/store.js";
import { createDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { recognizeCaller } from "../src/integrations/pms/recognition.js";

/** Deterministic UUIDs: valid in Postgres, stored as text by SQLite, so one seed serves both. */
const uuid = (value: number): string =>
  `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const ORG_ID = uuid(1);
const PROPERTY_ID = uuid(2);
const RESIDENT_COUNT = 200;
const CALL_COUNT = 200;

function iterations(): number {
  const flag = process.argv.findIndex((arg) => arg === "--iterations");
  const raw = flag >= 0 ? process.argv[flag + 1] : process.env.BENCH_ITERATIONS;
  const parsed = Number(raw ?? 2000);
  if (!Number.isInteger(parsed) || parsed < 1)
    throw new Error("iterations must be a positive integer");
  return parsed;
}

function percentile(sorted: number[], fraction: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function summarise(samples: number[]): { p50ms: number; p95ms: number; meanMs: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    p50ms: round(percentile(sorted, 0.5)),
    p95ms: round(percentile(sorted, 0.95)),
    meanMs: round(total / sorted.length),
  };
}

export function megabytes(bytes: number): number {
  return Math.round((bytes / 1024 / 1024) * 10) / 10;
}

async function seed(db: ReturnType<typeof createDb>["db"], phones: string[]): Promise<string[]> {
  await db.transaction(async (tx) => {
    await tx.run(sql`
      insert into organizations (id, name, caller_recognition)
      values (${ORG_ID}, ${"Bench PM"}, ${"greet_first_name"})
    `);
    await tx.run(sql`
      insert into properties (id, org_id, name, address)
      values (${PROPERTY_ID}, ${ORG_ID}, ${"Maple Court"}, ${"100 Maple St"})
    `);
    for (let i = 0; i < RESIDENT_COUNT; i++) {
      const unitId = uuid(1000 + i);
      const residentId = uuid(2000 + i);
      phones.push(`+1555${String(2_000_000 + i)}`);
      await tx.run(sql`
        insert into units (id, property_id, label) values (${unitId}, ${PROPERTY_ID}, ${String(i)})
      `);
      await tx.run(sql`
        insert into residents (id, org_id, unit_id, name, first_name)
        values (${residentId}, ${ORG_ID}, ${unitId}, ${`Resident ${i}`}, ${["Dana", "Ari", "Bea", "Cody", "Emil", "Fern", "Gus", "Hana"][i % 8]})
      `);
      await tx.run(sql`
        insert into resident_phones (id, org_id, resident_id, e164, type, source)
        values (${uuid(3000 + i)}, ${ORG_ID}, ${residentId}, ${phones[i]}, ${"mobile"}, ${"primary"})
      `);
    }
    for (let i = 0; i < CALL_COUNT; i++) {
      await tx.run(sql`
        insert into calls (id, org_id, property_id, provider, provider_call_id, twilio_call_sid, from_number, to_number)
        values (${uuid(4000 + i)}, ${ORG_ID}, ${PROPERTY_ID}, ${"twilio"}, ${`provider_${i}`}, ${`provider_${i}`}, ${`+1555${String(2_000_000 + i)}`}, ${"+15550000000"})
      `);
    }
  });
  return phones;
}

async function assertLookupReachesRecognizedBranch(
  db: ReturnType<typeof createDb>["db"],
  fromNumber: string,
): Promise<void> {
  const probe = await recognizeCaller(db, { orgId: ORG_ID, propertyId: PROPERTY_ID, fromNumber });
  if (probe.tier !== "recognized")
    throw new Error(`caller lookup did not resolve: ${probe.reason}`);
}

async function main(): Promise<void> {
  const count = iterations();
  const { db, sqlite } = createDb(process.env.BENCH_DB_PATH ?? "/tmp/tangerine-bench.db");
  try {
    await runMigrations({ db, sqlite });
    await db.run(sql`delete from organizations where id = ${ORG_ID}`);
    const phones = await seed(db, []);
    const store = new CallStore(db);
    await assertLookupReachesRecognizedBranch(db, phones[0] ?? "");

    for (let i = 0; i < 100; i++) {
      await recognizeCaller(db, {
        orgId: ORG_ID,
        propertyId: PROPERTY_ID,
        fromNumber: phones[i % phones.length] ?? "",
      });
      await store.appendTurn(uuid(4000 + (i % CALL_COUNT)), {
        role: "caller",
        content: `warm ${i}`,
      });
    }

    const rssBefore = process.memoryUsage().rss;
    const lookup: number[] = [];
    for (let i = 0; i < count; i++) {
      const started = performance.now();
      await recognizeCaller(db, {
        orgId: ORG_ID,
        propertyId: PROPERTY_ID,
        fromNumber: phones[i % phones.length] ?? "",
      });
      lookup.push(performance.now() - started);
    }

    const turns: number[] = [];
    for (let i = 0; i < count; i++) {
      const started = performance.now();
      await store.appendTurn(uuid(4000 + (i % CALL_COUNT)), {
        role: i % 2 === 0 ? "caller" : "agent",
        content: `turn ${i}`,
      });
      turns.push(performance.now() - started);
    }
    const rssAfter = process.memoryUsage().rss;

    console.log(
      JSON.stringify(
        {
          driver: "sqlite",
          iterations: count,
          callerLookup: summarise(lookup),
          turnPersistence: summarise(turns),
          rssBeforeMb: megabytes(rssBefore),
          rssAfterMb: megabytes(rssAfter),
          rssGrowthMb: megabytes(rssAfter - rssBefore),
        },
        null,
        2,
      ),
    );
  } finally {
    sqlite.close();
  }
}

const isMain = process.argv[1]?.endsWith("bench-storage.ts") ?? false;
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
