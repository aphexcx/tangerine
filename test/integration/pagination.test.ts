import { and, eq, type SQL, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { calls, type Property, properties } from "../../src/db/schema.js";
import {
  type Cursor,
  cursorCondition,
  cursorOrder,
  encodeCursor,
  type Page,
  page,
  parseCursor,
} from "../../src/http/pagination.js";
import { listCalls } from "../../src/storage/calls.js";
import { listWorkOrderNotes } from "../../src/storage/work-order-notes.js";
import { listWorkOrders } from "../../src/storage/work-orders.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const LISTED = [
  "calls",
  "documents",
  "properties",
  "residents",
  "webhook_deliveries",
  "webhook_endpoints",
  "work_orders",
];

type PlanRow = [number, number, number, string];

async function plan(query: SQL): Promise<string[]> {
  const rows = await db.values<PlanRow>(sql`explain query plan ${query}`);
  return rows.map((row) => row[3]);
}

describe("keyset pagination", () => {
  it.skipIf(spawnSync("sqlite3", ["-version"]).status !== 0)(
    "seeks deep emergency pages with bounded SQLite work",
    async () => {
      const org = await seedOrg(db);
      await db.run(sql`with recursive n(i) as (select 1 union all select i+1 from n where i<100000)
      insert into work_orders (id, org_id, property_id, title, description, priority, category, status, created_at, updated_at)
      select printf('00000000-0000-4000-8000-%012d', i), ${org.orgId}, ${org.propertyId}, 'test', '', 'emergency', 'other', 'open', i, i from n`);
      const cursor = encodeCursor({
        createdAt: new Date(1000),
        id: "00000000-0000-4000-8000-000000001000",
      });
      const prepared = vi.spyOn(sqlite, "prepare");
      await listWorkOrders(db, org.orgId, { limit: 50, sort: "emergency-first" });
      await listWorkOrders(db, org.orgId, {
        limit: 50,
        sort: "emergency-first",
        cursor: `0.${cursor}`,
      });
      const queries = prepared.mock.calls
        .map(([query]) => query)
        .filter((query) => query.includes('from "work_orders"'));
      prepared.mockRestore();
      const dir = mkdtempSync(join(tmpdir(), "tangerine-plan-"));
      try {
        const path = join(dir, "db.sqlite");
        writeFileSync(path, sqlite.serialize());
        const steps = (query: string | undefined, values: Array<string | number>) => {
          if (!query) throw new Error("production query not captured");
          let position = 0;
          const statement = query.replace(/\?/g, () => {
            const value = values[position++];
            if (value === undefined) throw new Error("missing query parameter");
            return typeof value === "number" ? String(value) : `'${value.replaceAll("'", "''")}'`;
          });
          expect(position).toBe(values.length);
          const result = spawnSync("sqlite3", [path], {
            input: `.stats vmstep\n${statement};\n`,
            encoding: "utf8",
          });
          expect(result.status, result.stderr).toBe(0);
          const count = /VM-steps:\s*(\d+)/.exec(result.stdout)?.[1];
          if (!count) throw new Error("missing VM step count");
          return Number(count);
        };
        const first = steps(queries[0], [org.orgId, 51]);
        const deep = steps(queries[1], [
          org.orgId,
          0,
          1000,
          "00000000-0000-4000-8000-000000001000",
          51,
        ]);
        expect(deep).toBeLessThan(first * 3);
        expect(deep).toBeLessThan(10000);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
  it("uses the new indexes for severity, notes, and emergency ordering", async () => {
    const cursor = encodeCursor({
      createdAt: new Date(1000),
      id: "00000000-0000-4000-8000-000000000000",
    });
    const prepared = vi.spyOn(sqlite, "prepare");
    await listCalls(db, "org", { limit: 50 });
    await listWorkOrderNotes(db, "org", "order", { limit: 50, cursor });
    await listWorkOrders(db, "org", { limit: 50, sort: "emergency-first", cursor: `0.${cursor}` });
    await listWorkOrders(db, "org", {
      limit: 50,
      sort: "emergency-first",
      cursor: `0.${cursor}`,
      status: "open",
      propertyId: "property",
    });
    const queries = prepared.mock.calls.map(([query]) => query);
    prepared.mockRestore();
    const explain = (query: string | undefined) => {
      if (!query) throw new Error("production query not captured");
      const params = Array.from(query.matchAll(/\?/g), () => 1);
      return sqlite
        .prepare(`explain query plan ${query}`)
        .all(...params)
        .map((row) => String(row.detail));
    };
    const severity = explain(queries.find((query) => query.includes("select triages.urgency")));
    expect(severity.join(" ")).toContain("triages_org_call_idx");
    const notes = explain(queries.find((query) => query.includes('from "work_order_notes"')));
    expect(notes.join(" ")).toContain("work_order_notes_org_order_created_idx");
    expect(notes.join(" ")).not.toContain("TEMP B-TREE");
    const orders = explain(queries.find((query) => query.includes('from "work_orders"')));
    expect(orders.join(" ")).toContain("work_orders_org_emergency_idx");
    expect(orders.join(" ")).not.toContain("TEMP B-TREE");
    const filtered = explain(queries.filter((query) => query.includes('from "work_orders"'))[2]);
    expect(filtered.join(" ")).toContain("work_orders_org_emergency_idx");
    expect(filtered.join(" ")).not.toContain("TEMP B-TREE");
  });

  it("rejects noncanonical cursor encodings", () => {
    const valid = Buffer.from(
      "2020-01-01T00:00:00.000Z|00000000-0000-4000-8000-000000000000",
    ).toString("base64url");
    expect(parseCursor(valid)).not.toBeNull();
    expect(parseCursor(`${valid}=`)).toBeNull();
    expect(parseCursor(`${valid}!`)).toBeNull();
  });
  it("has an (org_id, created_at, id) index on every listed table", async () => {
    const rows = await db.values<[string, string]>(sql`
      select name, sql from sqlite_master where type = 'index' and name like '%_org_created_idx'
    `);
    const byName = new Map(rows.map(([name, definition]) => [name, definition]));
    for (const table of LISTED) {
      const name = `${table}_org_created_idx`;
      const definition = byName.get(name);
      expect(definition, name).toBeDefined();
      expect(definition, name).toMatch(/\(`org_id`, ?`created_at`, ?`id`\)/);
    }
  });

  it("pages calls through an index scan with no sort, on the first page and after a cursor", async () => {
    const a = await seedOrg(db);
    const b = await seedOrg(db, { phoneNumber: "+15550002000", name: "Other" });
    for (const org of [a, b]) {
      await db.run(sql`
        with recursive g(n) as (select 1 union all select n + 1 from g where n < 5000)
        insert into calls (org_id, property_id, provider_call_id, twilio_call_sid,
          from_number, to_number, created_at)
        select ${org.orgId}, ${org.propertyId}, ${org.orgId} || '-' || n,
          ${org.orgId} || '-' || n, '+15551234567', '+15550001000',
          ${Date.now()} - n * 1000
        from g
      `);
    }
    await db.run(sql`analyze calls`);

    const first = db
      .select()
      .from(calls)
      .where(eq(calls.orgId, a.orgId))
      .orderBy(...cursorOrder(calls))
      .limit(51);
    const rows = await first;
    expect(rows).toHaveLength(51);
    const { items, nextCursor } = page(rows, 50);
    const cursor = parseCursor(nextCursor ?? undefined);
    if (!cursor) throw new Error("no cursor");
    const next = db
      .select()
      .from(calls)
      .where(and(eq(calls.orgId, a.orgId), cursorCondition(calls, cursor)))
      .orderBy(...cursorOrder(calls))
      .limit(51);

    for (const query of [first, next]) {
      const details = await plan(query.getSQL());
      expect(details.join("\n")).toContain("calls_org_created_idx");
      expect(details.join("\n")).not.toMatch(/SCAN calls(?! USING)/);
      expect(details.join("\n")).not.toContain("TEMP B-TREE");
    }
    expect((await plan(next.getSQL())).join("\n")).toContain("(created_at,id)<(?,?)");
    const second = await next;
    expect(second).toHaveLength(51);
    expect(new Set([...items, ...second].map((r) => r.id)).size).toBe(101);
  });

  it("stores created_at at millisecond precision so same-millisecond rows page without gaps", async () => {
    const { orgId } = await seedOrg(db);
    for (const micros of ["123100", "123200", "123300"]) {
      await db.insert(properties).values({
        orgId,
        name: micros,
        address: "1 St",
        createdAt: new Date(`2026-01-01T00:00:00.${micros}Z`),
      });
    }
    const listPage = (cursor: Cursor | null): Promise<Property[]> =>
      db
        .select()
        .from(properties)
        .where(
          and(
            eq(properties.orgId, orgId),
            cursor ? cursorCondition(properties, cursor) : undefined,
          ),
        )
        .orderBy(...cursorOrder(properties))
        .limit(2);
    const seen: string[] = [];
    let cursor: Cursor | null = null;
    for (let pages = 0; pages < 10; pages++) {
      const result: Page<Property> = page(await listPage(cursor), 1);
      seen.push(...result.items.map((r) => r.id));
      cursor = result.nextCursor ? parseCursor(result.nextCursor) : null;
      if (!cursor) break;
    }
    expect(new Set(seen).size).toBe(4);
    const stored = await db.select().from(properties).where(eq(properties.name, "123300"));
    expect(stored[0]?.createdAt.toISOString()).toBe("2026-01-01T00:00:00.123Z");
  });
});

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
