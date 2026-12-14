import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { externalIds, pmsConnections, residents } from "../../src/db/schema.js";
import { applyPage, emptyCounts } from "../../src/integrations/pms/apply.js";
import { connect } from "../../src/integrations/pms/connections.js";
import { parsePage } from "../../src/integrations/pms/connectors/appfolio/wire.js";
import { parseCredentialKeys } from "../../src/integrations/pms/credentials.js";
import { processOneConnection } from "../../src/integrations/pms/sync.js";
import type {
  CanonicalRecord,
  MirroredEntity,
  PmsConnector,
  PullPage,
} from "../../src/integrations/pms/types.js";
import { createMetrics } from "../../src/metrics.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const records: Record<"property" | "unit" | "resident", CanonicalRecord> = {
  property: { entity: "property", externalId: "p1", name: "Maple Court", address: "100 Maple St" },
  unit: { entity: "unit", externalId: "u1", propertyExternalId: "p1", label: "1A" },
  resident: {
    entity: "resident",
    externalId: "r1",
    name: "Dana Reyes",
    firstName: "Dana",
    email: null,
    phones: [{ raw: "312-555-0101", type: "mobile" }],
    unitExternalId: "u1",
  },
};

describe("AppFolio snapshot safety", () => {
  it("keeps page-by-page behavior for connectors that do not opt in", async () => {
    const snapshot = {
      feed: { kind: "snapshot" as const, pollMs: 900_000 },
      deletes: "absence_in_snapshot" as const,
    };
    const connector: PmsConnector = {
      kind: "rentvine",
      mappingVersion: 1,
      capabilities: { mirror: { property: snapshot, unit: snapshot }, write: {} },
      parseCredential: (value) => value,
      credentialHint: () => "test",
      parseAccountRef: (value) => value,
      verify: async () => {},
      async *pull<E extends MirroredEntity>(_ctx: unknown, entity: E) {
        if (entity === "unit") throw new Error("unit pull failed");
        if (entity === "property")
          yield {
            records: [records.property],
            deleted: [],
            cursor: null,
          } as unknown as PullPage<E>;
      },
    };
    const org = await seedOrg(db);
    const log = pino({ level: "silent" });
    const keyring = parseCredentialKeys(`k1:${randomBytes(32).toString("base64")}`);
    const registry = new Map([[connector.kind, connector]]);
    const connection = await connect({ db, log, registry, keyring }, org.orgId, {
      kind: "rentvine",
      accountRef: "test",
      credential: {},
    });
    await processOneConnection({ db, log, registry, keyring, metrics: createMetrics() });
    const mappings = await db
      .select()
      .from(externalIds)
      .where(eq(externalIds.connectionId, connection.id));
    expect(mappings.some((row) => row.entity === "property" && row.externalId === "p1")).toBe(true);
  });
  it("preserves the local resident when the occupancy and unit change", async () => {
    let moved = false;
    const snapshot = {
      feed: { kind: "snapshot" as const, pollMs: 900_000 },
      deletes: "absence_in_snapshot" as const,
    };
    const connector: PmsConnector = {
      kind: "appfolio",
      mappingVersion: 2,
      capabilities: {
        mirror: { property: snapshot, unit: snapshot, resident: snapshot },
        write: {},
      },
      parseCredential: (value) => value,
      credentialHint: () => "test",
      parseAccountRef: (value) => value,
      verify: async () => {},
      async *pull<E extends MirroredEntity>(_ctx: unknown, entity: E) {
        if (entity === "work_order") return;
        const rows =
          entity === "property"
            ? [{ Id: "p1", Name: "Maple", Address1: "100 Maple", HiddenAt: null }]
            : entity === "unit"
              ? [
                  { Id: "u1", PropertyId: "p1", Name: "1A", HiddenAt: null },
                  { Id: "u2", PropertyId: "p1", Name: "2A", HiddenAt: null },
                ]
              : [
                  {
                    Id: "tenant1",
                    OccupancyId: moved ? "occupancy2" : "occupancy1",
                    UnitId: moved ? "u2" : "u1",
                    FirstName: "Dana",
                    MiddleName: null,
                    LastName: "Reyes",
                    TenantType: "Financially Responsible",
                    Status: "Current",
                    MoveInOn: null,
                    MoveOutOn: null,
                    HiddenAt: null,
                    PhoneNumber: "312-555-0101",
                    Email: null,
                  },
                ];
        const { records: mapped } = parsePage(entity, { data: rows, next_page_path: null });
        yield { records: mapped, deleted: [], cursor: null } as PullPage<E>;
      },
    };
    const org = await seedOrg(db);
    const log = pino({ level: "silent" });
    const keyring = parseCredentialKeys(`k1:${randomBytes(32).toString("base64")}`);
    const registry = new Map([[connector.kind, connector]]);
    const connection = await connect({ db, log, registry, keyring }, org.orgId, {
      kind: "appfolio",
      accountRef: "test",
      credential: {},
    });
    const sync = () =>
      processOneConnection({ db, log, registry, keyring, metrics: createMetrics() });
    await sync();
    const [before] = await db.select().from(residents).where(eq(residents.orgId, org.orgId));
    expect(before?.unitId).toBeTruthy();
    moved = true;
    await db
      .update(pmsConnections)
      .set({ syncNextAt: new Date(0) })
      .where(eq(pmsConnections.id, connection.id));
    await sync();
    const after = await db.select().from(residents).where(eq(residents.orgId, org.orgId));
    expect(after).toHaveLength(1);
    expect(after[0]?.id).toBe(before?.id);
    expect(after[0]?.unitId).not.toBe(before?.unitId);
  });

  it.each(["property", "unit"] as const)(
    "does not restore stale residents after a failed %s restoration",
    async (removed) => {
      let fail = false;
      let includeResident = true;
      const snapshot = {
        feed: { kind: "snapshot" as const, pollMs: 900_000 },
        deletes: "absence_in_snapshot" as const,
      };
      const connector: PmsConnector = {
        kind: "appfolio",
        mappingVersion: 1,
        capabilities: {
          atomicSnapshot: true,
          mirror: { property: snapshot, unit: snapshot, resident: snapshot },
          write: {},
        },
        parseCredential: (value) => value,
        credentialHint: () => "test",
        parseAccountRef: (value) => value,
        verify: async () => {},
        async *pull<E extends MirroredEntity>(_ctx: unknown, entity: E) {
          if (entity === "work_order") return;
          const items =
            entity === "resident" && !includeResident
              ? []
              : [records[entity as keyof typeof records]];
          yield { records: items, deleted: [], cursor: null } as unknown as PullPage<E>;
          if (entity === "resident" && fail) throw new Error("later tenant page failed");
        },
      };
      const org = await seedOrg(db);
      const log = pino({ level: "silent" });
      const keyring = parseCredentialKeys(`k1:${randomBytes(32).toString("base64")}`);
      const registry = new Map([[connector.kind, connector]]);
      const connection = await connect({ db, log, registry, keyring }, org.orgId, {
        kind: "appfolio",
        accountRef: "test",
        credential: {},
      });
      const sync = () =>
        processOneConnection({ db, log, registry, keyring, metrics: createMetrics() });
      const due = () =>
        db
          .update(pmsConnections)
          .set({ syncNextAt: new Date(0), syncFullRequested: true })
          .where(eq(pmsConnections.id, connection.id));
      const unitId = async () =>
        (await db.select().from(residents).where(eq(residents.orgId, org.orgId)))[0]?.unitId;

      await sync();
      const originalUnit = await unitId();
      expect(originalUnit).toBeTruthy();
      const [current] = await db
        .select({ pass: pmsConnections.syncPass })
        .from(pmsConnections)
        .where(eq(pmsConnections.id, connection.id));
      await db.transaction((tx) =>
        applyPage(
          tx,
          { orgId: org.orgId, connectionId: connection.id, pass: current?.pass ?? 0 },
          removed,
          { records: [], deleted: [removed === "property" ? "p1" : "u1"], cursor: null },
          emptyCounts(),
        ),
      );
      expect(await unitId()).toBeNull();

      fail = true;
      await due();
      await sync();
      expect(await unitId()).toBeNull();
      const [mapping] = await db.select().from(externalIds).where(eq(externalIds.entity, removed));
      expect(mapping?.goneAt).not.toBeNull();

      fail = false;
      includeResident = false;
      await db
        .update(externalIds)
        .set({ lastSeenAt: new Date(0) })
        .where(eq(externalIds.connectionId, connection.id));
      await due();
      await sync();
      expect(await unitId()).toBeNull();

      includeResident = true;
      await due();
      await sync();
      expect(await unitId()).toBe(originalUnit);
    },
  );
});
