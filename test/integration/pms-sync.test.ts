import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  events,
  externalIds,
  pmsConnections,
  pmsCredentials,
  pmsSyncIssues,
  residentPhones,
  residents,
  units,
  webhookDeliveries,
  workOrders,
} from "../../src/db/schema.js";
import { WorkOrderUpdatedData } from "../../src/http/schemas.js";
import { applyPage, emptyCounts } from "../../src/integrations/pms/apply.js";
import {
  connect,
  disconnect,
  refresh,
  rotateCredential,
} from "../../src/integrations/pms/connections.js";
import { BuildiumConnector } from "../../src/integrations/pms/connectors/buildium/connector.js";
import { parseCredentialKeys, sealCredential } from "../../src/integrations/pms/credentials.js";
import {
  FULL_PASS_INTERVAL_MS,
  processOneConnection,
  SYNC_LEASE_MS,
} from "../../src/integrations/pms/sync.js";
import {
  type CanonicalRecord,
  ConnectorError,
  type MirroredEntity,
  type PmsConnector,
  type PullMode,
  type PullPage,
  type SyncCursor,
} from "../../src/integrations/pms/types.js";
import { createMetrics } from "../../src/metrics.js";
import { createWebhookEndpoint } from "../../src/storage/webhooks.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());

const log = pino({ level: "silent" });
const keyring = parseCredentialKeys(`k1:${randomBytes(32).toString("base64")}`);
const SECRET = "sk_synthetic_sync_secret_000";
const CREDENTIAL = { accessKey: "AK_SYNC_0001", secret: SECRET };

type Pages = Partial<Record<MirroredEntity, CanonicalRecord[][]>>;

function scripted(opts: {
  pages: () => Pages;
  onPage?: (entity: MirroredEntity, index: number) => Promise<void>;
  fail?: (entity: MirroredEntity) => Error | null;
  outcome?: (externalId: string) => "open" | "resolved" | "canceled" | "hidden" | "not_found";
  seen?: unknown[];
}): PmsConnector {
  const snapshot = {
    feed: { kind: "snapshot" as const, pollMs: 900_000 },
    deletes: "absence_in_snapshot" as const,
  };
  return {
    kind: "scripted",
    mappingVersion: 1,
    capabilities: {
      mirror: { property: snapshot, unit: snapshot, resident: snapshot, work_order: snapshot },
      write: {},
    },
    parseCredential: (input) => input,
    credentialHint: () => "0001",
    parseAccountRef: (input) => input,
    verify: async () => {},
    async *pull<E extends MirroredEntity>(ctx: { credential: unknown }, entity: E) {
      opts.seen?.push(ctx.credential);
      const error = opts.fail?.(entity);
      if (error) throw error;
      const pages = opts.pages()[entity] ?? [];
      for (const [index, records] of pages.entries()) {
        yield { records, deleted: [], cursor: null } as unknown as PullPage<E>;
        await opts.onPage?.(entity, index);
      }
    },
    ...(opts.outcome
      ? { workOrderOutcome: async (_ctx: unknown, id: string) => opts.outcome?.(id) ?? "open" }
      : {}),
  };
}

const property = (): CanonicalRecord => ({
  entity: "property",
  externalId: "p1",
  name: "Maple Court",
  address: "100 Maple St",
});
const unit = (): CanonicalRecord => ({
  entity: "unit",
  externalId: "u1",
  propertyExternalId: "p1",
  label: "1A",
});
const resident = (): CanonicalRecord => ({
  entity: "resident",
  externalId: "r1",
  name: "Dana Reyes",
  firstName: "Dana",
  email: null,
  phones: [
    { raw: "(312) 555-0101", type: "mobile" },
    { raw: "312-555-0102", type: "work" },
  ],
  unitExternalId: "u1",
});
const workOrder = (): CanonicalRecord => ({
  entity: "work_order",
  externalId: "w1",
  propertyExternalId: "p1",
  unitExternalId: "u1",
  status: "open",
  priority: "urgent",
  title: "Leaking sink",
  description: "Kitchen sink drips",
});
const everything = (): Pages => ({
  property: [[property()]],
  unit: [[unit()]],
  resident: [[resident()]],
  work_order: [[workOrder()]],
});

async function setup(connector: PmsConnector, logger = log) {
  const org = await seedOrg(db);
  const registry = new Map([[connector.kind, connector]]);
  const connection = await connect({ db, log: logger, registry, keyring }, org.orgId, {
    kind: connector.kind,
    accountRef: "acct",
    credential: CREDENTIAL,
  });
  const metrics = createMetrics();
  const sync = () => processOneConnection({ db, log: logger, metrics, registry, keyring });
  return { org, connectionId: connection.id, sync, metrics };
}

const connectionRow = async (id: string) =>
  (await db.select().from(pmsConnections).where(eq(pmsConnections.id, id)))[0];

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a row");
  return value;
}

const dueNow = (id: string, full = true) =>
  db
    .update(pmsConnections)
    .set({ syncNextAt: new Date(Date.now() - 1000), syncFullRequested: full })
    .where(eq(pmsConnections.id, id));

const applyDirect = async (
  scope: { orgId: string; connectionId: string },
  entity: MirroredEntity,
  records: CanonicalRecord[],
  deleted: string[] = [],
) => {
  const pass = must(await connectionRow(scope.connectionId)).syncPass;
  return db.transaction((tx) =>
    applyPage(
      tx,
      { ...scope, pass },
      entity,
      { records, deleted, cursor: null } as unknown as PullPage<MirroredEntity>,
      emptyCounts(),
    ),
  );
};

beforeEach(() => truncateAll(db));

describe("pms sync worker", () => {
  it("does not log or retain a mirrored status write when its page transaction rolls back", async () => {
    const lines: string[] = [];
    const logger = pino({ level: "info" }, { write: (line) => lines.push(line) });
    let pages = everything();
    const { org, connectionId, sync } = await setup(scripted({ pages: () => pages }), logger);
    await createWebhookEndpoint(db, org.orgId, {
      url: "https://example.test/hook",
      events: ["work_order.updated"],
    });
    await sync();
    pages = {
      ...everything(),
      work_order: [[{ ...workOrder(), status: "assigned" } as CanonicalRecord]],
    };
    await dueNow(connectionId);
    lines.length = 0;
    sqlite.exec(
      "CREATE TRIGGER test_pms_rollback BEFORE UPDATE OF sync_state ON pms_connections WHEN EXISTS (SELECT 1 FROM work_orders WHERE status = 'assigned') BEGIN SELECT RAISE(ABORT, 'test rollback'); END",
    );
    try {
      await sync();
    } finally {
      sqlite.exec("DROP TRIGGER IF EXISTS test_pms_rollback");
    }
    const [row] = await db.select().from(workOrders).where(eq(workOrders.orgId, org.orgId));
    expect(row?.status).toBe("open");
    expect((await connectionRow(connectionId))?.lastError).not.toBeNull();
    expect(
      await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.orgId, org.orgId)),
    ).toHaveLength(0);
    const transitions = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.machine === "work-order");
    expect(transitions).toHaveLength(0);
  });

  it("logs committed mirrored status writes but not unchanged page replays", async () => {
    const lines: string[] = [];
    const logger = pino({ level: "info" }, { write: (line) => lines.push(line) });
    let pages = everything();
    const { connectionId, sync } = await setup(scripted({ pages: () => pages }), logger);
    await sync();
    pages = {
      ...everything(),
      work_order: [[{ ...workOrder(), status: "assigned" } as CanonicalRecord]],
    };
    await dueNow(connectionId);
    await sync();
    await dueNow(connectionId);
    await sync();
    const transitions = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.machine === "work-order");
    expect(transitions).toHaveLength(1);
    expect(transitions[0]).toMatchObject({
      from: "open",
      event: "set_assigned",
      to: "assigned",
      actor: "pms",
    });
  });

  it("mirrors status reversals and emits updates only for changed statuses", async () => {
    const { org, connectionId, sync } = await setup(scripted({ pages: everything }));
    await createWebhookEndpoint(db, org.orgId, {
      url: "https://example.test/hook",
      events: ["work_order.updated"],
    });
    await sync();
    const scope = { orgId: org.orgId, connectionId };
    const statuses = ["resolved", "open", "open", "canceled", "assigned"] as const;
    for (const [index, status] of statuses.entries()) {
      await applyDirect(scope, "work_order", [
        { ...workOrder(), status, title: `revision ${index}` } as CanonicalRecord,
      ]);
      const [row] = await db.select().from(workOrders).where(eq(workOrders.orgId, org.orgId));
      expect(row?.status).toBe(status);
    }
    const deliveries = await db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.orgId, org.orgId));
    expect(
      deliveries.map((delivery) => WorkOrderUpdatedData.parse(delivery.payload).workOrder.status),
    ).toEqual(["resolved", "open", "canceled", "assigned"]);
  });

  it("connects and mirrors Buildium rental records through the shared worker", async () => {
    const org = await seedOrg(db);
    const connector = new BuildiumConnector({ minIntervalMs: 0 });
    const registry = new Map([["buildium", connector]]);
    const pages: Record<string, unknown[]> = {
      "/v1/rentals": [{ Id: 1, Name: "Buildium Home" }],
      "/v1/rentals/units": [{ Id: 2, PropertyId: 1, UnitNumber: "4B" }],
      "/v1/leases": [
        {
          Id: 3,
          UnitId: 2,
          LeaseStatus: "Active",
          LeaseFromDate: "2020-01-01",
          LeaseToDate: null,
          CurrentTenants: [{ Id: 4 }],
        },
      ],
      "/v1/leases/tenants": [
        {
          Id: 4,
          FirstName: "Ada",
          LastName: "Smith",
          PhoneNumbers: [{ Number: "202-555-0101", Type: "Cell" }],
        },
      ],
    };
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      const rows = pages[url.pathname] ?? [];
      const offset = Number(url.searchParams.get("offset"));
      const limit = Number(url.searchParams.get("limit"));
      return Response.json(rows.slice(offset, offset + limit), {
        headers: { "x-total-count": String(rows.length) },
      });
    };
    await expect(
      connect({ db, log, registry, keyring, fetchImpl }, org.orgId, {
        kind: "buildium",
        accountRef: "sandbox",
        credential: { clientId: "synthetic", clientSecret: "synthetic" },
      }),
    ).rejects.toThrow("credentials do not match the buildium credential shape");
    const connection = await connect({ db, log, registry, keyring, fetchImpl }, org.orgId, {
      kind: "buildium",
      accountRef: "sandbox",
      credential: { clientId: "synthetic", clientSecret: "synthetic", experimental: true },
    });
    expect(
      await processOneConnection({
        db,
        log,
        metrics: createMetrics(),
        registry,
        keyring,
        fetchImpl,
      }),
    ).toBe(true);
    expect((await connectionRow(connection.id))?.lastError).toBeNull();
    const maps = await db
      .select()
      .from(externalIds)
      .where(eq(externalIds.connectionId, connection.id));
    expect(maps.map((row) => row.entity).sort()).toEqual(["property", "resident", "unit"]);
    expect(await db.select().from(residents).where(eq(residents.orgId, org.orgId))).toMatchObject([
      { name: "Ada Smith" },
    ]);
    expect(
      await db.select().from(residentPhones).where(eq(residentPhones.orgId, org.orgId)),
    ).toHaveLength(1);
    const legacy = sealCredential(
      keyring,
      { orgId: org.orgId, connectionId: connection.id },
      {
        clientId: "synthetic",
        clientSecret: "synthetic",
      },
    );
    await db
      .update(pmsCredentials)
      .set(legacy)
      .where(eq(pmsCredentials.connectionId, connection.id));
    await db
      .update(pmsConnections)
      .set({ syncNextAt: new Date(0) })
      .where(eq(pmsConnections.id, connection.id));
    let requested = false;
    expect(
      await processOneConnection({
        db,
        log,
        metrics: createMetrics(),
        registry,
        keyring,
        fetchImpl: async () => {
          requested = true;
          throw new Error("unexpected request");
        },
      }),
    ).toBe(true);
    expect(requested).toBe(false);
    expect((await connectionRow(connection.id))?.lastError).toContain("experimental: true");
    expect(
      await db.select().from(pmsCredentials).where(eq(pmsCredentials.connectionId, connection.id)),
    ).toHaveLength(1);
    expect(await db.select().from(residents).where(eq(residents.orgId, org.orgId))).toHaveLength(1);
    await expect(
      rotateCredential({ db, log, registry, keyring, fetchImpl }, org.orgId, connection.id, {
        clientId: "synthetic",
        clientSecret: "synthetic",
      }),
    ).rejects.toThrow("credentials do not match the buildium credential shape");
    await rotateCredential({ db, log, registry, keyring, fetchImpl }, org.orgId, connection.id, {
      clientId: "synthetic",
      clientSecret: "synthetic",
      experimental: true,
    });
    expect((await connectionRow(connection.id))?.status).toBe("active");
    expect((await connectionRow(connection.id))?.lastError).toBeNull();
  });
  it("mirrors a full pass into local rows, links the existing property, and schedules the next", async () => {
    const seen: unknown[] = [];
    const { org, connectionId, sync } = await setup(scripted({ pages: everything, seen }));

    expect(await sync()).toBe(true);
    expect(seen[0]).toEqual(CREDENTIAL);

    const maps = await db
      .select()
      .from(externalIds)
      .where(eq(externalIds.connectionId, connectionId));
    expect(maps.map((m) => m.entity).sort()).toEqual([
      "property",
      "resident",
      "unit",
      "work_order",
    ]);
    expect(maps.find((m) => m.entity === "property")?.localId).toBe(org.propertyId);

    const [person] = await db.select().from(residents).where(eq(residents.orgId, org.orgId));
    expect(person).toMatchObject({ name: "Dana Reyes", firstName: "Dana", phone: "+13125550101" });
    const phones = await db
      .select()
      .from(residentPhones)
      .where(eq(residentPhones.residentId, must(person).id));
    expect(phones.map((p) => [p.e164, p.type]).sort()).toEqual([
      ["+13125550101", "mobile"],
      ["+13125550102", "work"],
    ]);
    const [order] = await db.select().from(workOrders).where(eq(workOrders.orgId, org.orgId));
    expect(order).toMatchObject({ status: "open", residentId: null });

    const row = await connectionRow(connectionId);
    expect(row).toMatchObject({
      status: "active",
      syncFullRequested: false,
      syncAttempts: 0,
      lastError: null,
      syncLeaseToken: null,
    });
    expect(row?.lastFullSyncAt).not.toBeNull();
    expect(must(row).syncNextAt.getTime()).toBeGreaterThan(Date.now() + 10 * 60_000);
    expect(await sync()).toBe(false);
  });

  it("detaches a resident and resolves a work order the next full pass no longer sees", async () => {
    let pages = everything();
    const { org, connectionId, sync } = await setup(
      scripted({ pages: () => pages, outcome: () => "resolved" }),
    );
    await createWebhookEndpoint(db, org.orgId, {
      url: "https://example.test/hook",
      events: ["work_order.updated"],
    });
    await sync();
    pages = { property: [[property()]], unit: [[unit()]], resident: [[]], work_order: [[]] };
    await dueNow(connectionId);
    await sync();

    const [person] = await db.select().from(residents).where(eq(residents.orgId, org.orgId));
    expect(person?.unitId).toBeNull();
    const [order] = await db.select().from(workOrders).where(eq(workOrders.orgId, org.orgId));
    expect(order?.status).toBe("resolved");
    const gone = await db.select().from(externalIds).where(eq(externalIds.entity, "resident"));
    expect(gone[0]?.goneAt).not.toBeNull();

    const [event] = await db
      .select()
      .from(events)
      .where(and(eq(events.orgId, org.orgId), eq(events.type, "work_order.updated")));
    expect(event).toBeTruthy();
    const [delivery] = await db
      .select()
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.orgId, org.orgId),
          eq(webhookDeliveries.eventType, "work_order.updated"),
        ),
      );
    const data = WorkOrderUpdatedData.parse(delivery?.payload);
    expect(data.changed).toEqual(["status"]);
    expect(data.workOrder.status).toBe("resolved");
  });

  it("retries an outcome lookup that failed, on the next pass", async () => {
    let pages = everything();
    let lookups = 0;
    const { org, connectionId, sync } = await setup(
      scripted({
        pages: () => pages,
        outcome: () => {
          lookups++;
          if (lookups === 1) throw new ConnectorError("unavailable", "503 from vendor");
          return "resolved";
        },
      }),
    );
    await sync();
    pages = { ...everything(), work_order: [[]] };
    await dueNow(connectionId);
    await sync();
    const [open] = await db.select().from(workOrders).where(eq(workOrders.orgId, org.orgId));
    expect(open?.status).toBe("open");
    expect(must(await connectionRow(connectionId)).lastError).toBeNull();

    await dueNow(connectionId, false);
    await sync();
    const [resolved] = await db.select().from(workOrders).where(eq(workOrders.orgId, org.orgId));
    expect(resolved?.status).toBe("resolved");
    expect(lookups).toBe(2);
  });

  it("keeps a suppressed number suppressed, and keeps a number that moves between primary and additional", async () => {
    let pages = everything();
    const { org, sync, connectionId } = await setup(scripted({ pages: () => pages }));
    await sync();
    const [person] = await db.select().from(residents).where(eq(residents.orgId, org.orgId));
    const residentId = must(person).id;
    await db
      .update(residentPhones)
      .set({ recognitionSuppressedAt: new Date() })
      .where(eq(residentPhones.e164, "+13125550102"));

    const changed = {
      ...(resident() as Extract<CanonicalRecord, { entity: "resident" }>),
      email: "dana@example.com",
    };
    pages = { ...everything(), resident: [[changed]] };
    await dueNow(connectionId);
    await sync();
    const after = await db
      .select()
      .from(residentPhones)
      .where(eq(residentPhones.residentId, residentId));
    expect(after.find((p) => p.e164 === "+13125550102")?.recognitionSuppressedAt).not.toBeNull();

    const swapped = { ...changed, phones: [...changed.phones].reverse() };
    pages = { ...everything(), resident: [[swapped]] };
    await dueNow(connectionId);
    await sync();
    const phones = await db
      .select()
      .from(residentPhones)
      .where(eq(residentPhones.residentId, residentId));
    expect(phones.map((p) => [p.e164, p.source, p.type]).sort()).toEqual([
      ["+13125550101", "additional", "mobile"],
      ["+13125550102", "primary", "work"],
    ]);
  });

  it("stops scheduling after the vendor rejects the credential, and never stores the secret", async () => {
    const { connectionId, sync } = await setup(
      scripted({
        pages: everything,
        fail: () => new ConnectorError("auth", "401 Unauthorized", { statusCode: 401 }),
      }),
    );
    expect(await sync()).toBe(true);
    const row = await connectionRow(connectionId);
    expect(row?.status).toBe("auth_failed");
    expect(row?.lastError).toBe("PMS authentication failed (HTTP 401)");
    expect(JSON.stringify(row)).not.toContain(SECRET);
    await dueNow(connectionId);
    expect(await sync()).toBe(false);
  });

  it("backs off on a transient failure and keeps the mirror", async () => {
    let failing = false;
    const { org, connectionId, sync } = await setup(
      scripted({
        pages: everything,
        fail: () =>
          failing
            ? new ConnectorError("unavailable", "503 from vendor", { statusCode: 503 })
            : null,
      }),
    );
    await sync();
    failing = true;
    await dueNow(connectionId);
    await sync();
    const row = await connectionRow(connectionId);
    expect(row).toMatchObject({
      status: "active",
      lastError: "PMS unavailable (HTTP 503)",
      syncLeaseToken: null,
    });
    expect(must(row).syncNextAt.getTime()).toBeGreaterThan(Date.now());
    expect(await db.select().from(residents).where(eq(residents.orgId, org.orgId))).toHaveLength(1);
  });

  it("does not count rate-limited passes toward the failure backoff", async () => {
    let failure: ConnectorError | null = null;
    const { connectionId, sync } = await setup(
      scripted({ pages: everything, fail: () => failure }),
    );
    await sync();
    failure = new ConnectorError("rate_limited", "429 from vendor", {
      statusCode: 429,
      retryAfterMs: 5_000,
    });
    for (let pass = 0; pass < 3; pass++) {
      await dueNow(connectionId);
      expect(await sync()).toBe(true);
    }
    failure = new ConnectorError("unavailable", "503 from vendor", { statusCode: 503 });
    await dueNow(connectionId);
    const before = Date.now();
    await sync();
    const delayMs = must(await connectionRow(connectionId)).syncNextAt.getTime() - before;
    expect(delayMs).toBeGreaterThanOrEqual(55_000);
    expect(delayMs).toBeLessThanOrEqual(65_000);
  });

  it("redacts an ordinary error without a SQLSTATE from sync health and logs", async () => {
    const lines: string[] = [];
    const logger = pino({ level: "debug" }, { write: (line: string) => lines.push(line) });
    const privateMessage = "synthetic-private-resident-value-6731";
    const { connectionId, sync } = await setup(
      scripted({ pages: everything, fail: () => new Error(privateMessage) }),
      logger,
    );
    await sync();
    expect(must(await connectionRow(connectionId)).lastError).toBe("internal error during sync");
    expect(lines.join("\n")).not.toContain(privateMessage);
  });

  it("records a safe category when a vanished work order lookup throws private text", async () => {
    const lines: string[] = [];
    const logger = pino({ level: "debug" }, { write: (line: string) => lines.push(line) });
    const privateMessage = "synthetic-private-outcome-credential";
    const privateId = "https://vendor.test/work-orders/synthetic-private-order-token";
    let pages: Pages = {
      ...everything(),
      work_order: [[{ ...workOrder(), externalId: privateId }]],
    };
    const { connectionId, sync } = await setup(
      scripted({
        pages: () => pages,
        outcome: () => {
          throw new Error(privateMessage, { cause: new Error(privateMessage) });
        },
      }),
      logger,
    );
    await sync();
    pages = { ...everything(), work_order: [[]] };
    await dueNow(connectionId);
    await sync();
    expect(lines.join("\n")).not.toContain(privateMessage);
    const warning = lines
      .map((line) => JSON.parse(line))
      .find((line) => line.msg === "work order outcome lookup failed; retrying next pass");
    expect(lines.join("\n")).not.toContain(privateId);
    const [order] = await db
      .select()
      .from(workOrders)
      .where(eq(workOrders.orgId, must(await connectionRow(connectionId)).orgId));
    expect(warning).toMatchObject({
      workOrderId: must(order).id,
      failureKind: "internal",
      operation: "work_order_outcome",
      error: "internal error during sync",
    });
    expect(warning).not.toHaveProperty("externalId");
    expect(must(await connectionRow(connectionId)).lastError).toBeNull();
  });

  it.each([
    ["auth", 401, "PMS authentication failed (HTTP GET 401)", "auth_failed"],
    ["rate_limited", 429, "PMS rate limited (HTTP GET 429)", "active"],
    ["unavailable", 503, "PMS unavailable (HTTP GET 503)", "active"],
    ["invalid", 422, "PMS response invalid (HTTP GET 422)", "active"],
    ["not_found", 404, "PMS resource not found (HTTP GET 404)", "active"],
  ] as const)(
    "records only safe metadata for a %s connector failure",
    async (kind, statusCode, message, status) => {
      const lines: string[] = [];
      const logger = pino({ level: "debug" }, { write: (line: string) => lines.push(line) });
      const privateMessage = "synthetic-private-connector-token";
      const failure = new ConnectorError(kind, privateMessage, { statusCode, method: "GET" });
      failure.cause = new Error(privateMessage);
      const { connectionId, sync } = await setup(
        scripted({ pages: everything, fail: () => failure }),
        logger,
      );
      await sync();
      const row = must(await connectionRow(connectionId));
      expect(row).toMatchObject({ status, lastError: message, syncLeaseToken: null });
      expect(JSON.stringify(row)).not.toContain(privateMessage);
      expect(lines.join("\n")).not.toContain(privateMessage);
      const warning = lines
        .map((line) => JSON.parse(line))
        .find((line) => line.msg === "pms sync failed");
      expect(warning).toMatchObject({
        failureKind: kind,
        operation: "sync",
        method: "GET",
        statusCode,
        error: message,
      });
      expect(warning).not.toHaveProperty("cause");
    },
  );

  it("records only the SQLSTATE when applying a page fails, never the record's values", async () => {
    const lines: string[] = [];
    const logger = pino({ level: "debug" }, { write: (line: string) => lines.push(line) });
    const broken = {
      ...(resident() as Extract<CanonicalRecord, { entity: "resident" }>),
      email: "dana\u0000@example.com",
    };
    const { connectionId, sync } = await setup(
      scripted({ pages: () => ({ ...everything(), resident: [[broken]] }) }),
      logger,
    );
    await sync();
    const row = must(await connectionRow(connectionId));
    expect(row.status).toBe("active");
    expect(row.lastError).toBe("internal error during sync (SQLSTATE 22021)");
    for (const text of [JSON.stringify(row), ...lines]) {
      expect(text).not.toContain("Dana");
      expect(text).not.toContain("555-010");
      expect(text).not.toContain("example.com");
    }
  });

  it("marks nothing gone when a full pass fails before every feed reaches its end", async () => {
    let pages = everything();
    let failing = false;
    const { org, connectionId, sync } = await setup(
      scripted({
        pages: () => pages,
        fail: (entity) =>
          failing && entity === "work_order" ? new ConnectorError("unavailable", "503") : null,
      }),
    );
    await sync();
    pages = { property: [[property()]], unit: [[]], resident: [[]], work_order: [[]] };
    failing = true;
    await dueNow(connectionId);
    await sync();

    const maps = await db
      .select()
      .from(externalIds)
      .where(eq(externalIds.connectionId, connectionId));
    expect(maps.filter((m) => m.goneAt !== null)).toEqual([]);
    const [person] = await db.select().from(residents).where(eq(residents.orgId, org.orgId));
    expect(person?.unitId).not.toBeNull();
    expect(must(await connectionRow(connectionId)).syncFullRequested).toBe(true);
  });

  it("drops a mapping whose local row is gone and mirrors the record into a new row", async () => {
    const { org, connectionId, sync } = await setup(scripted({ pages: everything }));
    await sync();
    const scope = { orgId: org.orgId, connectionId };
    const [before] = await db.select().from(workOrders).where(eq(workOrders.orgId, org.orgId));
    await db.delete(workOrders).where(eq(workOrders.id, must(before).id));

    await applyDirect(scope, "work_order", [workOrder()]);

    const after = await db.select().from(workOrders).where(eq(workOrders.orgId, org.orgId));
    expect(after).toHaveLength(1);
    expect(after[0]?.id).not.toBe(before?.id);
    const maps = await db
      .select()
      .from(externalIds)
      .where(and(eq(externalIds.connectionId, connectionId), eq(externalIds.entity, "work_order")));
    expect(maps.map((m) => m.localId)).toEqual([after[0]?.id]);
  });

  it("re-attaches a detached resident when their unit comes back", async () => {
    const { org, connectionId, sync } = await setup(scripted({ pages: everything }));
    await sync();
    const scope = {
      orgId: org.orgId,
      connectionId,
      pass: must(await connectionRow(connectionId)).syncPass,
    };
    const apply = (entity: MirroredEntity, records: CanonicalRecord[], deleted: string[] = []) =>
      db.transaction((tx) =>
        applyPage(
          tx,
          scope,
          entity,
          { records, deleted, cursor: null } as unknown as PullPage<typeof entity>,
          emptyCounts(),
        ),
      );
    const unitOf = async () =>
      (await db.select().from(residents).where(eq(residents.orgId, org.orgId)))[0]?.unitId;
    const attached = await unitOf();
    expect(attached).not.toBeNull();

    await apply("unit", [], ["u1"]);
    expect(await unitOf()).toBeNull();

    await apply("unit", [unit()]);
    expect(await unitOf()).toBe(attached);
  });

  it("re-attaches only the residents of the unit that came back", async () => {
    const second = { ...unit(), externalId: "u2", label: "2B" } as CanonicalRecord;
    const neighbour = {
      ...resident(),
      externalId: "r2",
      name: "Sam Lee",
      firstName: "Sam",
      phones: [{ raw: "(312) 555-0199", type: "mobile" }],
      unitExternalId: "u2",
    } as CanonicalRecord;
    const pages = (): Pages => ({
      ...everything(),
      unit: [[unit(), second]],
      resident: [[resident(), neighbour]],
    });
    const { org, connectionId, sync } = await setup(scripted({ pages }));
    await sync();
    const scope = { orgId: org.orgId, connectionId };
    const unitsByName = async () =>
      Object.fromEntries(
        (await db.select().from(residents).where(eq(residents.orgId, org.orgId))).map((r) => [
          r.name,
          r.unitId,
        ]),
      );
    const attached = await unitsByName();
    expect(attached["Dana Reyes"]).not.toBeNull();
    expect(attached["Sam Lee"]).not.toBeNull();

    await applyDirect(scope, "unit", [], ["u1", "u2"]);
    await applyDirect(scope, "unit", [unit()]);

    expect(await unitsByName()).toEqual({ "Dana Reyes": attached["Dana Reyes"], "Sam Lee": null });
  });

  it("leaves a resident the PMS deleted detached when their unit comes back", async () => {
    const { org, connectionId, sync } = await setup(scripted({ pages: everything }));
    await sync();
    const scope = { orgId: org.orgId, connectionId };
    const unitOf = async () =>
      (await db.select().from(residents).where(eq(residents.orgId, org.orgId)))[0]?.unitId;
    expect(await unitOf()).not.toBeNull();

    await applyDirect(scope, "unit", [], ["u1"]);
    await applyDirect(scope, "resident", [], ["r1"]);
    await applyDirect(scope, "unit", [unit()]);

    expect(await unitOf()).toBeNull();
  });

  it("leaves residents off a unit that is still gone when their property comes back", async () => {
    const { org, connectionId, sync } = await setup(scripted({ pages: everything }));
    await sync();
    const scope = { orgId: org.orgId, connectionId };
    const unitOf = async () =>
      (await db.select().from(residents).where(eq(residents.orgId, org.orgId)))[0]?.unitId;
    expect(await unitOf()).not.toBeNull();

    await applyDirect(scope, "unit", [], ["u1"]);
    await applyDirect(scope, "property", [], ["p1"]);
    await applyDirect(scope, "property", [property()]);

    expect(await unitOf()).toBeNull();
  });

  it("restores every live unit's residents for a property, clears their sentinel hashes and recomputes them on apply", async () => {
    const secondUnit = { ...unit(), externalId: "u2", label: "2B" } as CanonicalRecord;
    const thirdUnit = { ...unit(), externalId: "u3", label: "3C" } as CanonicalRecord;
    const otherProperty = {
      ...property(),
      externalId: "p2",
      address: "200 Elsewhere St",
    } as CanonicalRecord;
    const otherUnit = {
      ...unit(),
      externalId: "u4",
      propertyExternalId: "p2",
      label: "4D",
    } as CanonicalRecord;
    const secondResident = {
      ...resident(),
      externalId: "r2",
      name: "Resident Two",
      phones: [],
      unitExternalId: "u2",
    } as CanonicalRecord;
    const thirdResident = {
      ...resident(),
      externalId: "r3",
      name: "Resident Three",
      phones: [],
      unitExternalId: "u3",
    } as CanonicalRecord;
    const otherResident = {
      ...resident(),
      externalId: "r4",
      name: "Resident Four",
      phones: [],
      unitExternalId: "u4",
    } as CanonicalRecord;
    const { org, connectionId, sync } = await setup(
      scripted({
        pages: () => ({
          ...everything(),
          property: [[property(), otherProperty]],
          unit: [[unit(), secondUnit, thirdUnit, otherUnit]],
          resident: [[resident(), secondResident, thirdResident, otherResident]],
        }),
      }),
    );
    await sync();
    const scope = { orgId: org.orgId, connectionId };
    const mappings = () =>
      db.select().from(externalIds).where(eq(externalIds.connectionId, connectionId));
    const before = await mappings();
    const unitId = (externalId: string) =>
      must(before.find((m) => m.entity === "unit" && m.externalId === externalId)).localId;
    const residentRow = async (externalId: string) => {
      const id = must(
        before.find((m) => m.entity === "resident" && m.externalId === externalId),
      ).localId;
      return must((await db.select().from(residents).where(eq(residents.id, id)))[0]);
    };
    await applyDirect(scope, "unit", [], ["u3"]);
    await applyDirect(scope, "property", [], ["p1", "p2"]);
    for (const [externalId, parent] of [
      ["r1", "u1"],
      ["r2", "u2"],
      ["r3", "u3"],
      ["r4", "u4"],
    ] as const) {
      expect((await residentRow(externalId)).unitId).toBeNull();
      expect(
        must((await mappings()).find((m) => m.entity === "resident" && m.externalId === externalId))
          .contentHash,
      ).toBe(`gone:unit:${unitId(parent)}`);
    }
    await applyDirect(scope, "property", [property()]);
    expect((await residentRow("r1")).unitId).toBe(unitId("u1"));
    expect((await residentRow("r2")).unitId).toBe(unitId("u2"));
    expect((await residentRow("r3")).unitId).toBeNull();
    expect((await residentRow("r4")).unitId).toBeNull();
    for (const externalId of ["r1", "r2"]) {
      expect(
        must((await mappings()).find((m) => m.entity === "resident" && m.externalId === externalId))
          .contentHash,
      ).toBe("");
    }
    await applyDirect(scope, "resident", [resident(), secondResident]);
    for (const externalId of ["r1", "r2"]) {
      const original = must(
        before.find((m) => m.entity === "resident" && m.externalId === externalId),
      );
      expect(original.contentHash).toMatch(/^[a-f0-9]{64}$/);
      expect(
        must((await mappings()).find((m) => m.entity === "resident" && m.externalId === externalId))
          .contentHash,
      ).toBe(original.contentHash);
    }
  });

  it("asks for a full pass when an incremental pass restores a unit", async () => {
    let pages = everything();
    const { org, connectionId, sync } = await setup(scripted({ pages: () => pages }));
    await sync();

    pages = { ...everything(), unit: [[]] };
    await dueNow(connectionId, false);
    await sync();
    const [person] = await db.select().from(residents).where(eq(residents.orgId, org.orgId));
    expect(person?.unitId).toBeNull();
    expect(must(await connectionRow(connectionId)).syncFullRequested).toBe(false);

    pages = everything();
    await dueNow(connectionId, false);
    await sync();
    expect(must(await connectionRow(connectionId)).syncFullRequested).toBe(true);
  });

  it("stops without writing when the connection is disconnected mid-pass", async () => {
    let orgId = "";
    let id = "";
    const connector = scripted({
      pages: () => ({
        ...everything(),
        property: [[property()], [{ ...property(), externalId: "p2", address: "2 Elm St" }]],
      }),
      onPage: async (entity, index) => {
        if (entity === "property" && index === 0) await disconnect(db, orgId, id);
      },
    });
    const { org, connectionId, sync } = await setup(connector);
    orgId = org.orgId;
    id = connectionId;

    expect(await sync()).toBe(true);
    const maps = await db
      .select()
      .from(externalIds)
      .where(eq(externalIds.connectionId, connectionId));
    expect(maps.map((m) => m.externalId)).toEqual(["p1"]);
    const row = await connectionRow(connectionId);
    expect(row).toMatchObject({ status: "disconnected", lastSyncedAt: null });
  });

  it("keeps an on-demand refresh requested while a pass runs", async () => {
    let orgId = "";
    let id = "";
    const { org, connectionId, sync } = await setup(
      scripted({
        pages: everything,
        onPage: async (entity) => {
          if (entity === "unit") await refresh(db, orgId, id, { full: false });
        },
      }),
    );
    orgId = org.orgId;
    id = connectionId;
    await sync();
    const row = await connectionRow(connectionId);
    expect(must(row).syncNextAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(await sync()).toBe(true);
  });

  it("lets only one of two concurrent workers claim a connection", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { sync } = await setup(
      scripted({
        pages: everything,
        onPage: async (entity) => {
          if (entity === "property") await gate;
        },
      }),
    );
    const first = sync();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await sync()).toBe(false);
    release();
    expect(await first).toBe(true);
  });
  it("lets a pass already running finish after an on-demand refresh", async () => {
    let orgId = "";
    let id = "";
    const { org, connectionId, sync } = await setup(
      scripted({
        pages: everything,
        onPage: async (entity) => {
          if (entity === "property") await refresh(db, orgId, id, { full: false });
        },
      }),
    );
    orgId = org.orgId;
    id = connectionId;
    await sync();
    expect(must(await connectionRow(connectionId)).lastSyncedAt).not.toBeNull();
    const maps = await db
      .select()
      .from(externalIds)
      .where(eq(externalIds.connectionId, connectionId));
    expect(maps.map((m) => m.entity).sort()).toEqual([
      "property",
      "resident",
      "unit",
      "work_order",
    ]);
  });

  it.each(["canceled", "hidden", "not_found"] as const)(
    "takes an order the PMS reports %s off the open orders",
    async (outcome) => {
      let pages = everything();
      const { org, connectionId, sync } = await setup(
        scripted({ pages: () => pages, outcome: () => outcome }),
      );
      await sync();
      pages = { ...everything(), work_order: [[]] };
      await dueNow(connectionId);
      await sync();
      const [order] = await db.select().from(workOrders).where(eq(workOrders.orgId, org.orgId));
      expect(order?.status).toBe("canceled");
    },
  );

  const orderRange = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => ({
      ...workOrder(),
      externalId: `w${from + i}`,
    }));

  it("looks up at most fifty vanished orders a pass and reaches a newer order on the next", async () => {
    let pages: Pages = { ...everything(), work_order: [orderRange(1, 51)] };
    const lookups: string[][] = [[]];
    const { connectionId, sync } = await setup(
      scripted({
        pages: () => pages,
        outcome: (externalId) => {
          lookups.at(-1)?.push(externalId);
          return "open";
        },
      }),
    );
    await sync();
    pages = { ...everything(), work_order: [orderRange(51, 51)] };
    await dueNow(connectionId);
    lookups.push([]);
    await sync();
    await new Promise((resolve) => setTimeout(resolve, 5));
    pages = { ...everything(), work_order: [[]] };
    for (let pass = 0; pass < 3; pass++) {
      await dueNow(connectionId);
      lookups.push([]);
      await sync();
    }
    expect(lookups[0]).toEqual([]);
    expect(lookups[1]).toHaveLength(50);
    expect(lookups[2]).toHaveLength(50);
    expect(lookups[2]?.[0]).toBe("w51");
    expect(lookups[3]).toHaveLength(50);
    expect(lookups[4]).toHaveLength(50);
    expect(new Set(lookups.slice(2, 4).flat()).size).toBe(51);
  });

  it("resolves a newer order behind fifty failing lookups, across a restart, and keeps retrying them", async () => {
    let pages: Pages = { ...everything(), work_order: [orderRange(1, 51)] };
    const lookups: string[][] = [[]];
    const connector = scripted({
      pages: () => pages,
      outcome: (externalId) => {
        lookups.at(-1)?.push(externalId);
        if (externalId !== "w51") throw new Error("upstream unavailable");
        return "resolved";
      },
    });
    const { org, connectionId, sync } = await setup(connector);
    await sync();
    pages = { ...everything(), work_order: [orderRange(51, 51)] };
    await dueNow(connectionId);
    lookups.push([]);
    await sync();
    await new Promise((resolve) => setTimeout(resolve, 5));
    pages = { ...everything(), work_order: [[]] };
    const restarted = () =>
      processOneConnection({
        db,
        log,
        metrics: createMetrics(),
        registry: new Map([[connector.kind, connector]]),
        keyring,
      });
    await dueNow(connectionId);
    lookups.push([]);
    await restarted();
    const status = async (externalId: string) => {
      const [row] = await db
        .select({ status: workOrders.status })
        .from(workOrders)
        .innerJoin(externalIds, eq(externalIds.localId, workOrders.id))
        .where(and(eq(workOrders.orgId, org.orgId), eq(externalIds.externalId, externalId)));
      return row?.status;
    };
    expect(lookups[1]).toHaveLength(50);
    expect(lookups[2]).toContain("w51");
    expect(await status("w51")).toBe("resolved");
    await dueNow(connectionId);
    lookups.push([]);
    await restarted();
    expect(lookups[3]).toHaveLength(50);
    expect([...must(lookups[3])].sort()).toEqual(
      orderRange(1, 50)
        .map((o) => o.externalId)
        .sort(),
    );
    expect(await status("w1")).toBe("open");
  });

  const goneOrders = async (connectionId: string) =>
    (
      await db
        .select({ externalId: externalIds.externalId, goneAt: externalIds.goneAt })
        .from(externalIds)
        .where(
          and(eq(externalIds.connectionId, connectionId), eq(externalIds.entity, "work_order")),
        )
    )
      .filter((row) => row.goneAt !== null)
      .map((row) => row.externalId)
      .sort();

  it("marks orders gone when the next full pass is claimed in the millisecond of their last sighting", async () => {
    let pages: Pages = { ...everything(), work_order: [orderRange(1, 3)] };
    const { connectionId, sync } = await setup(scripted({ pages: () => pages }));
    await sync();
    const [lastSighting] = await db
      .select({ at: externalIds.lastSeenAt })
      .from(externalIds)
      .where(and(eq(externalIds.connectionId, connectionId), eq(externalIds.externalId, "w2")));
    pages = { ...everything(), work_order: [orderRange(3, 3)] };
    vi.useFakeTimers({ toFake: ["Date"], now: must(lastSighting).at });
    try {
      await dueNow(connectionId);
      await sync();
    } finally {
      vi.useRealTimers();
    }
    expect(await goneOrders(connectionId)).toEqual(["w1", "w2"]);
  });

  it("marks nothing gone that a full pass saw while the clock stepped backwards", async () => {
    let stepBack = false;
    const pages: Pages = { ...everything(), work_order: [orderRange(1, 3)] };
    const { connectionId, sync } = await setup(
      scripted({
        pages: () => pages,
        onPage: async () => {
          if (stepBack) vi.setSystemTime(Date.now() - 3_600_000);
          stepBack = false;
        },
      }),
    );
    await sync();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      await dueNow(connectionId);
      stepBack = true;
      await sync();
    } finally {
      vi.useRealTimers();
    }
    expect(stepBack).toBe(false);
    expect(await goneOrders(connectionId)).toEqual([]);
  });

  it("marks an order recorded before pass numbers existed gone on the first full pass that misses it", async () => {
    let pages: Pages = { ...everything(), work_order: [orderRange(1, 2)] };
    const { connectionId, sync } = await setup(scripted({ pages: () => pages }));
    await sync();
    await db.update(pmsConnections).set({ syncPass: 0 }).where(eq(pmsConnections.id, connectionId));
    await db
      .update(externalIds)
      .set({ seenPass: 0 })
      .where(eq(externalIds.connectionId, connectionId));
    pages = { ...everything(), work_order: [orderRange(1, 1)] };
    await dueNow(connectionId);
    await sync();
    expect(await goneOrders(connectionId)).toEqual(["w2"]);
  });

  it("keeps mirrored rows and their links after a disconnect", async () => {
    const { org, connectionId, sync } = await setup(scripted({ pages: everything }));
    await sync();
    const mappings = () =>
      db.select().from(externalIds).where(eq(externalIds.connectionId, connectionId));
    const before = await mappings();
    await disconnect(db, org.orgId, connectionId);
    expect(await mappings()).toEqual(before);
    const [person] = await db.select().from(residents).where(eq(residents.orgId, org.orgId));
    const [order] = await db.select().from(workOrders).where(eq(workOrders.orgId, org.orgId));
    expect(person?.unitId).toBeTruthy();
    expect(order?.unitId).toBe(person?.unitId);
  });

  it("links an existing unit whose label differs only by a number sign, as caller lookup does", async () => {
    const { org, connectionId, sync } = await setup(
      scripted({
        pages: () => ({
          property: [[property()]],
          unit: [[{ ...unit(), label: "Apt #4B" } as CanonicalRecord]],
        }),
      }),
    );
    const [local] = await db
      .insert(units)
      .values({ propertyId: org.propertyId, label: "Apt 4B" })
      .returning({ id: units.id });

    await sync();

    const rows = await db.select().from(units).where(eq(units.propertyId, org.propertyId));
    expect(rows.map((u) => [u.id, u.label])).toEqual([[must(local).id, "Apt #4B"]]);
    const [map] = await db
      .select()
      .from(externalIds)
      .where(and(eq(externalIds.connectionId, connectionId), eq(externalIds.entity, "unit")));
    expect(map?.localId).toBe(must(local).id);
  });

  it.each([
    ["11-1", "1-11"],
    ["2-01", "20-1"],
    ["B-12", "B1-2"],
    ["11 1", "111"],
    ["Unit", "Apt"],
    ["Unit", ""],
  ])("keeps local unit %s apart from a mirrored unit %s", async (localLabel, remoteLabel) => {
    const { org, connectionId, sync } = await setup(
      scripted({
        pages: () => ({
          property: [[property()]],
          unit: [[{ ...unit(), label: remoteLabel } as CanonicalRecord]],
        }),
      }),
    );
    const [local] = await db
      .insert(units)
      .values({ propertyId: org.propertyId, label: localLabel })
      .returning({ id: units.id });

    await sync();

    const rows = await db.select().from(units).where(eq(units.propertyId, org.propertyId));
    expect(rows.find((u) => u.id === must(local).id)?.label).toBe(localLabel);
    const created = rows.filter((u) => u.id !== must(local).id);
    expect(created.map((u) => u.label)).toEqual([remoteLabel]);
    const maps = await db
      .select()
      .from(externalIds)
      .where(and(eq(externalIds.connectionId, connectionId), eq(externalIds.entity, "unit")));
    expect(maps.map((m) => m.localId)).toEqual([must(created[0]).id]);
  });

  it("links and renames nothing when two local units match a mirrored unit", async () => {
    const { org, connectionId, sync } = await setup(
      scripted({
        pages: () => ({
          property: [[property()]],
          unit: [[{ ...unit(), label: "4B" } as CanonicalRecord]],
        }),
      }),
    );
    await db.insert(units).values([
      { propertyId: org.propertyId, label: "Apt 4B" },
      { propertyId: org.propertyId, label: "#4B" },
    ]);

    await sync();

    const rows = await db.select().from(units).where(eq(units.propertyId, org.propertyId));
    expect(rows.map((u) => u.label).sort()).toEqual(["#4B", "Apt 4B"]);
    const maps = await db
      .select()
      .from(externalIds)
      .where(and(eq(externalIds.connectionId, connectionId), eq(externalIds.entity, "unit")));
    expect(maps).toEqual([]);
    const issues = await db
      .select()
      .from(pmsSyncIssues)
      .where(eq(pmsSyncIssues.connectionId, connectionId));
    expect(issues.map(({ entity, externalId, kind }) => ({ entity, externalId, kind }))).toEqual([
      { entity: "unit", externalId: "u1", kind: "ambiguous_match" },
    ]);
  });

  it("records a gone unit for a person to review", async () => {
    let pages = everything();
    const { connectionId, sync } = await setup(scripted({ pages: () => pages }));
    await sync();
    pages = { property: [[property()]], unit: [[]], resident: [[]], work_order: [[]] };
    await dueNow(connectionId);
    await sync();
    const issues = await db
      .select()
      .from(pmsSyncIssues)
      .where(eq(pmsSyncIssues.connectionId, connectionId));
    expect(issues.map(({ entity, externalId, kind }) => ({ entity, externalId, kind }))).toEqual([
      { entity: "unit", externalId: "u1", kind: "gone" },
    ]);
  });

  it("leaves a phone it cannot read out of caller lookup", async () => {
    const unreadable = {
      ...resident(),
      phones: [
        { raw: "call the office", type: "mobile" },
        { raw: "143-555-0101", type: "home" },
      ],
    } as CanonicalRecord;
    const { org, sync } = await setup(
      scripted({ pages: () => ({ ...everything(), resident: [[unreadable]] }) }),
    );
    await sync();
    const [person] = await db.select().from(residents).where(eq(residents.orgId, org.orgId));
    expect(person?.phone).toBeNull();
    expect(
      await db.select().from(residentPhones).where(eq(residentPhones.orgId, org.orgId)),
    ).toEqual([]);
  });
});

type Pull = { entity: MirroredEntity; mode: PullMode; cursor: SyncCursor | null };

function polled(opts: {
  pulls: Pull[];
  pages: (entity: MirroredEntity) => PullPage[];
  unitFeed?: "modified_since" | "snapshot";
  mappingVersion?: () => number;
}): PmsConnector {
  const modifiedSince = {
    feed: { kind: "modified_since" as const, pollMs: 900_000 },
    deletes: "tombstone" as const,
  };
  const snapshot = {
    feed: { kind: "snapshot" as const, pollMs: 900_000 },
    deletes: "absence_in_snapshot" as const,
  };
  return {
    kind: "polled",
    get mappingVersion() {
      return opts.mappingVersion?.() ?? 1;
    },
    capabilities: {
      mirror: {
        property: modifiedSince,
        unit: opts.unitFeed === "snapshot" ? snapshot : modifiedSince,
      },
      write: {},
    },
    parseCredential: (input) => input,
    credentialHint: () => "0001",
    parseAccountRef: (input) => input,
    verify: async () => {},
    async *pull<E extends MirroredEntity>(
      _ctx: unknown,
      entity: E,
      mode: PullMode,
      cursor: SyncCursor | null,
    ) {
      opts.pulls.push({ entity, mode, cursor });
      for (const page of opts.pages(entity)) yield page as unknown as PullPage<E>;
    },
  };
}

const propertyPage = (at: string, records = [property()]): PullPage =>
  ({ records, deleted: [], cursor: { at } }) as PullPage;

describe("pms sync passes", () => {
  it("keeps Tangerine's caller notes and triage when the PMS rewrites a mirrored order", async () => {
    let pages = everything();
    const { org, connectionId, sync } = await setup(scripted({ pages: () => pages }));
    await sync();
    const local =
      "\n\nCaller note (2026-11-01 09:00): Water reaches the hallway\n\nTriage: Active leak";
    await db
      .update(workOrders)
      .set({ description: `Kitchen sink drips${local}` })
      .where(eq(workOrders.orgId, org.orgId));
    pages = {
      ...everything(),
      work_order: [
        [{ ...workOrder(), description: "Sink replaced, drip returned" } as CanonicalRecord],
      ],
    };
    await dueNow(connectionId);
    await sync();
    const [order] = await db.select().from(workOrders).where(eq(workOrders.orgId, org.orgId));
    expect(order?.description).toBe(`Sink replaced, drip returned${local}`);
  });

  it("changes nothing when a page with deletes is applied again", async () => {
    const { org, connectionId, sync } = await setup(
      scripted({
        pages: () => ({
          ...everything(),
          unit: [[unit(), { ...unit(), externalId: "u2", label: "2B" } as CanonicalRecord]],
        }),
      }),
    );
    await sync();
    const scope = {
      orgId: org.orgId,
      connectionId,
      pass: must(await connectionRow(connectionId)).syncPass,
    };
    const page = {
      records: [unit()],
      deleted: ["u2"],
      cursor: null,
    } as unknown as PullPage<"unit">;
    const apply = async () => {
      const counts = emptyCounts();
      await db.transaction((tx) => applyPage(tx, scope, "unit", page, counts));
      return counts;
    };
    expect(await apply()).toEqual({ ...emptyCounts(), unchanged: 1, gone: 1 });
    expect(await apply()).toEqual({ ...emptyCounts(), unchanged: 1 });
  });

  it("mirrors a new order without a call and without a webhook", async () => {
    const { org, sync } = await setup(scripted({ pages: everything }));
    await createWebhookEndpoint(db, org.orgId, {
      url: "https://example.test/hook",
      events: ["work_order.created", "work_order.updated"],
    });
    await sync();
    const [order] = await db.select().from(workOrders).where(eq(workOrders.orgId, org.orgId));
    expect(order).toMatchObject({ externalRef: "w1", callId: null });
    const deliveries = await db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.orgId, org.orgId));
    expect(deliveries.map((delivery) => delivery.eventType)).toEqual([]);
  });

  it("mirrors an order again after its local row was deleted", async () => {
    const { org, connectionId, sync } = await setup(scripted({ pages: everything }));
    await sync();
    await db.delete(workOrders).where(eq(workOrders.orgId, org.orgId));
    await dueNow(connectionId);
    await sync();
    const orders = await db.select().from(workOrders).where(eq(workOrders.orgId, org.orgId));
    const [mapping] = await db
      .select()
      .from(externalIds)
      .where(and(eq(externalIds.connectionId, connectionId), eq(externalIds.entity, "work_order")));
    expect(orders.map((order) => order.id)).toEqual([mapping?.localId]);
  });

  it("leaves a vanished order as it was and marks only its mapping gone without an outcome lookup", async () => {
    let pages = everything();
    const { org, connectionId, sync } = await setup(scripted({ pages: () => pages }));
    await sync();
    pages = { ...everything(), work_order: [[]] };
    await dueNow(connectionId);
    await sync();
    const [order] = await db.select().from(workOrders).where(eq(workOrders.orgId, org.orgId));
    expect(order?.status).toBe("open");
    const [mapping] = await db
      .select()
      .from(externalIds)
      .where(and(eq(externalIds.connectionId, connectionId), eq(externalIds.entity, "work_order")));
    expect(mapping?.goneAt).not.toBeNull();
  });

  it("asks for a full pass when an atomic snapshot pass restores a unit", async () => {
    let pages = everything();
    const base = scripted({ pages: () => pages });
    const { connectionId, sync } = await setup({
      ...base,
      capabilities: { ...base.capabilities, atomicSnapshot: true },
    });
    await sync();
    pages = { ...everything(), unit: [[]] };
    await dueNow(connectionId, false);
    await sync();
    expect(must(await connectionRow(connectionId)).syncFullRequested).toBe(false);

    pages = everything();
    await dueNow(connectionId, false);
    await sync();
    expect(must(await connectionRow(connectionId)).syncFullRequested).toBe(true);
  });

  it("renews the lease with every applied page", async () => {
    let id = "";
    const leases: (Date | null)[] = [];
    const { connectionId, sync } = await setup(
      scripted({
        pages: () => ({
          ...everything(),
          property: [[property()], [{ ...property(), externalId: "p2", address: "2 Elm St" }]],
        }),
        onPage: async (entity, index) => {
          if (entity !== "property") return;
          if (index === 0) {
            await db
              .update(pmsConnections)
              .set({ syncLeaseUntil: new Date(Date.now() - 1000) })
              .where(eq(pmsConnections.id, id));
            return;
          }
          leases.push(must(await connectionRow(id)).syncLeaseUntil);
        },
      }),
    );
    id = connectionId;
    const floor = Date.now() + SYNC_LEASE_MS - 60_000;
    await sync();
    expect(must(leases[0] ?? undefined).getTime()).toBeGreaterThan(floor);
  });

  it("runs a full pass once the last one is a day old, and incremental passes before that", async () => {
    const pulls: Pull[] = [];
    const { connectionId, sync } = await setup(
      polled({ pulls, pages: (entity) => (entity === "property" ? [propertyPage("1")] : []) }),
    );
    await sync();
    for (const age of [FULL_PASS_INTERVAL_MS - 60_000, FULL_PASS_INTERVAL_MS + 60_000]) {
      await db
        .update(pmsConnections)
        .set({
          lastFullSyncAt: new Date(Date.now() - age),
          syncFullRequested: false,
          syncNextAt: new Date(Date.now() - 1000),
        })
        .where(eq(pmsConnections.id, connectionId));
      await sync();
    }
    expect(pulls.filter((pull) => pull.entity === "property").map((pull) => pull.mode)).toEqual([
      "full",
      "incremental",
      "full",
    ]);
  });

  it("forces a full pass when the connector's mapping version changes", async () => {
    const pulls: Pull[] = [];
    let version = 1;
    const { connectionId, sync } = await setup(
      polled({
        pulls,
        pages: (entity) => (entity === "property" ? [propertyPage("1")] : []),
        mappingVersion: () => version,
      }),
    );
    await sync();
    await dueNow(connectionId, false);
    await sync();
    version = 2;
    await dueNow(connectionId, false);
    await sync();
    expect(pulls.filter((pull) => pull.entity === "property").map((pull) => pull.mode)).toEqual([
      "full",
      "incremental",
      "full",
    ]);
  });

  it("pulls a snapshot feed in full on an incremental pass, and a polled feed from its cursor", async () => {
    const pulls: Pull[] = [];
    const { connectionId, sync } = await setup(
      polled({
        pulls,
        unitFeed: "snapshot",
        pages: (entity) =>
          entity === "property"
            ? [propertyPage("7")]
            : [{ records: [unit()], deleted: [], cursor: { at: "9" } } as PullPage],
      }),
    );
    await sync();
    await dueNow(connectionId, false);
    await sync();
    expect(pulls.slice(2)).toEqual([
      { entity: "property", mode: "incremental", cursor: { at: "7" } },
      { entity: "unit", mode: "full", cursor: null },
    ]);
  });

  it("saves a cursor only with the page it came with", async () => {
    const pulls: Pull[] = [];
    const broken = { ...property(), externalId: "p2", name: null } as unknown as CanonicalRecord;
    const { connectionId, sync } = await setup(
      polled({
        pulls,
        pages: (entity) =>
          entity === "property" ? [propertyPage("1"), propertyPage("2", [broken])] : [],
      }),
    );
    await sync();
    const row = must(await connectionRow(connectionId));
    expect(row.lastError).not.toBeNull();
    expect((row.syncState as { cursors?: unknown }).cursors).toEqual({ property: { at: "1" } });
  });

  it("leaves a connection to the worker whose lease is still live", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = false;
    const { sync } = await setup(
      scripted({
        pages: everything,
        onPage: async (entity) => {
          if (entity !== "property" || blocked) return;
          blocked = true;
          await gate;
        },
      }),
    );
    const first = sync();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = await sync();
    release();
    await first;
    expect(second).toBe(false);
  });
});
