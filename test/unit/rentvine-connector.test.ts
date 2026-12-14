import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { WORLD } from "../../sim/world.js";
import {
  RentvineConnector,
  type RentvineCredential,
  rentvineConnector,
} from "../../src/integrations/pms/connectors/rentvine/connector.js";
import {
  type ConnectorContext,
  ConnectorError,
  type MirroredEntity,
  type PullMode,
  type PullPage,
  type SyncCursor,
} from "../../src/integrations/pms/types.js";
import {
  FakeRentvine,
  type RentvineWorld,
  seedFromWorld,
  serveFakeRentvine,
} from "../fakes/rentvine.js";

const credential: RentvineCredential = {
  accessKey: "rvkey-unit-test-a1b2",
  secret: "rvsecret-unit-c3d4",
};
const DAY = 24 * 3600_000;

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

function ctx(fetchImpl?: typeof fetch): ConnectorContext<RentvineCredential> {
  return {
    accountRef: "acme",
    credential,
    log: pino({ level: "silent" }),
    signal: new AbortController().signal,
    ...(fetchImpl ? { fetchImpl } : {}),
  };
}

async function start(world: RentvineWorld, pageSize?: number) {
  const fake = new FakeRentvine({ world, credential });
  const served = await serveFakeRentvine(fake);
  closers.push(served.close);
  const connector = new RentvineConnector({
    baseUrl: () => served.baseUrl,
    minIntervalMs: 0,
    ...(pageSize ? { pageSize } : {}),
  });
  async function pull<E extends MirroredEntity>(
    entity: E,
    mode: PullMode = "full",
    cursor: SyncCursor | null = null,
  ): Promise<PullPage<E>[]> {
    const pages: PullPage<E>[] = [];
    for await (const page of connector.pull(ctx(), entity, mode, cursor)) pages.push(page);
    return pages;
  }
  return { fake, connector, pull };
}

const records = <E extends MirroredEntity>(pages: PullPage<E>[]) => pages.flatMap((p) => p.records);
const deleted = <E extends MirroredEntity>(pages: PullPage<E>[]) => pages.flatMap((p) => p.deleted);

async function rejection(promise: Promise<unknown>): Promise<ConnectorError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ConnectorError) return err;
    throw err;
  }
  throw new Error("expected the call to fail");
}

function world(): RentvineWorld {
  return seedFromWorld({
    properties: [{ name: "Maple Court", address: "100 Maple St", units: ["1A", "2C", "3B", "4D"] }],
    residents: [
      { name: "Avery Quinn", unit: "1A", phone: "+18435550111", email: "avery@example.com" },
      { name: "Jordan Ellis", unit: "1A", phone: null, firstName: null },
      { name: "Morgan Reyes", unit: "2C", phone: "(843) 555-0113" },
      { name: "Sam Okafor", unit: "3B", phone: "+18435550116" },
      { name: "Riley Park", unit: "4D", phone: "+18435550117" },
    ],
    openWorkOrders: [
      { unit: "1A", title: "Leaking faucet", description: "Drips all night.", priority: "routine" },
      {
        unit: "2C",
        title: "No heat",
        description: "Radiator cold.",
        priority: "emergency",
        vendorAssigned: true,
      },
    ],
  });
}

describe("RentvineConnector configuration", () => {
  it("checks the tenant item and current lease membership before authorization", async () => {
    const connector = new RentvineConnector({ minIntervalMs: 0 });
    let active = true;
    let moveInDate: string | null = "2020-01-01";
    const fetchImpl: typeof fetch = async (input) => {
      const path = new URL(String(input)).pathname;
      return Response.json(
        path.endsWith("/tenants/338")
          ? {
              contact: { contactID: "338", firstName: "Avery", name: "Avery Quinn" },
              leases: [
                {
                  lease: {
                    leaseID: "2213",
                    unitID: "96",
                    primaryLeaseStatusID: "2",
                    startDate: "2020-01-01",
                    endDate: null,
                  },
                },
              ],
            }
          : [
              {
                leaseTenant: {
                  contactID: "338",
                  isCosigner: false,
                  isActive: active,
                  moveInDate,
                  moveOutDate: null,
                },
                contact: { contactID: "338", name: "Avery", email: null, phone: null },
              },
            ],
      );
    };
    await expect(
      connector.verifyResident(ctx(fetchImpl), {
        residentExternalId: "2213:338",
        unitExternalId: "96",
        name: "Avery Quinn",
      }),
    ).resolves.toBe(true);
    active = false;
    await expect(
      connector.verifyResident(ctx(fetchImpl), {
        residentExternalId: "2213:338",
        unitExternalId: "96",
        name: "Avery Quinn",
      }),
    ).resolves.toBe(false);
    active = true;
    moveInDate = null;
    await expect(
      connector.verifyResident(ctx(fetchImpl), {
        residentExternalId: "2213:338",
        unitExternalId: "96",
        name: "Avery Quinn",
      }),
    ).resolves.toBe(false);
    moveInDate = "2999-01-01";
    await expect(
      connector.verifyResident(ctx(fetchImpl), {
        residentExternalId: "2213:338",
        unitExternalId: "96",
        name: "Avery Quinn",
      }),
    ).resolves.toBe(false);
  });
  it("is exported as the registry's rentvine connector, read-only", () => {
    expect(rentvineConnector.kind).toBe("rentvine");
    expect(rentvineConnector.capabilities.write).toEqual({});
    expect(rentvineConnector.capabilities.mirror.work_order?.feed.kind).toBe("snapshot");
    expect(rentvineConnector.capabilities.mirror.resident?.feed).toEqual({
      kind: "modified_since",
      pollMs: 15 * 60_000,
    });
  });

  it("parses a strict, trimmed, non-empty credential and hints its last four", () => {
    expect(rentvineConnector.parseCredential({ accessKey: " key-1234 ", secret: " s " })).toEqual({
      accessKey: "key-1234",
      secret: "s",
    });
    for (const bad of [
      { accessKey: "key", secret: "  " },
      { accessKey: "key" },
      { accessKey: "key", secret: "s", extra: 1 },
      "key:secret",
    ]) {
      expect(() => rentvineConnector.parseCredential(bad)).toThrow();
    }
    expect(rentvineConnector.credentialHint({ accessKey: "rvkey-9f3e", secret: "x" })).toBe("9f3e");
  });

  it.each(["acme", "acme-pm", "a", "a1", "x".repeat(63)])("accepts the account %s", (ref) => {
    expect(rentvineConnector.parseAccountRef(ref)).toBe(ref);
  });

  it.each(["", "Acme", "-acme", "acme-", "acme.evil.com", "acme/x", "x".repeat(64), "acme pm"])(
    "rejects the account %j",
    (ref) => {
      expect(() => rentvineConnector.parseAccountRef(ref)).toThrow(ConnectorError);
    },
  );

  it("calls the account's subdomain with Basic auth, and keeps the credential out of errors", async () => {
    const seen: { url: string; authorization: string | null }[] = [];
    const fetchImpl = (async (url: URL, init: RequestInit) => {
      seen.push({
        url: String(url),
        authorization: new Headers(init.headers).get("authorization"),
      });
      return seen.length === 1
        ? Response.json([])
        : Response.json({ error: "Forbidden" }, { status: 403 });
    }) as typeof fetch;
    const connector = new RentvineConnector({ minIntervalMs: 0 });
    await connector.verify(ctx(fetchImpl));
    const err = await rejection(connector.verify(ctx(fetchImpl)));
    expect(err.kind).toBe("auth");
    const basic = Buffer.from(`${credential.accessKey}:${credential.secret}`).toString("base64");
    expect(seen[0]).toEqual({
      url: "https://acme.rentvine.com/api/manager/maintenance/work-order/statuses",
      authorization: `Basic ${basic}`,
    });
    for (const secret of [credential.accessKey, credential.secret, basic]) {
      expect(err.message).not.toContain(secret);
    }
  });

  it("reads a refused key as an auth failure", async () => {
    const connector = new RentvineConnector({ minIntervalMs: 0 });
    const fetchImpl = (async () =>
      Response.json({ error: "Unauthorized" }, { status: 401 })) as unknown as typeof fetch;
    const err = await rejection(connector.verify(ctx(fetchImpl)));
    expect({ kind: err.kind, statusCode: err.opts.statusCode }).toEqual({
      kind: "auth",
      statusCode: 401,
    });
  });

  it("fails authorization for a member whose move-out date has passed", async () => {
    const connector = new RentvineConnector({ minIntervalMs: 0 });
    let moveOutDate: string | null = null;
    const fetchImpl: typeof fetch = async (input) =>
      Response.json(
        new URL(String(input)).pathname.endsWith("/tenants/338")
          ? {
              contact: { contactID: "338", firstName: "Avery", name: "Avery Quinn" },
              leases: [
                {
                  lease: {
                    leaseID: "2213",
                    unitID: "96",
                    primaryLeaseStatusID: "2",
                    startDate: "2020-01-01",
                    endDate: null,
                  },
                },
              ],
            }
          : [
              {
                leaseTenant: {
                  contactID: "338",
                  isCosigner: false,
                  isActive: true,
                  moveInDate: "2020-01-01",
                  moveOutDate,
                },
                contact: { contactID: "338", name: "Avery", email: null, phone: null },
              },
            ],
      );
    const verify = () =>
      connector.verifyResident(ctx(fetchImpl), {
        residentExternalId: "2213:338",
        unitExternalId: "96",
        name: "Avery Quinn",
      });
    await expect(verify()).resolves.toBe(true);
    moveOutDate = "2021-06-30";
    await expect(verify()).resolves.toBe(false);
  });
});

describe("RentvineConnector residents", () => {
  it("a full pass mirrors only current, non-cosigner members of active leases", async () => {
    const w = world();
    const [lease1A, lease2C, lease3B, lease4D] = w.leases;
    if (!lease1A || !lease2C || !lease3B || !lease4D) throw new Error("world");
    lease1A.tenants.push(
      {
        leaseTenantID: 9900,
        contactID: 5002,
        isPrimary: false,
        isCosigner: true,
        isActive: true,
        moveInDate: null,
        moveOutDate: null,
      },
      {
        leaseTenantID: 9901,
        contactID: 5003,
        isPrimary: false,
        isCosigner: false,
        isActive: false,
        moveInDate: null,
        moveOutDate: null,
      },
    );
    const [, jordan] = lease1A.tenants;
    if (jordan) jordan.moveOutDate = "2099-01-31";
    const [morgan] = lease2C.tenants;
    if (morgan) morgan.moveOutDate = "2020-01-31";
    lease3B.primaryLeaseStatusID = 1;
    lease4D.unitID = null;
    const { fake, pull } = await start(w);

    const residents = records(await pull("resident"));
    expect(residents).toEqual([
      {
        entity: "resident",
        externalId: `${lease1A.leaseID}:5000`,
        name: "Avery Quinn",
        firstName: "Avery",
        email: "avery@example.com",
        phones: [{ raw: "+18435550111", type: "other" }],
        unitExternalId: String(lease1A.unitID),
      },
      {
        entity: "resident",
        externalId: `${lease1A.leaseID}:5001`,
        name: "Jordan Ellis",
        firstName: null,
        email: null,
        phones: [],
        unitExternalId: String(lease1A.unitID),
      },
    ]);
    const exports = fake.requests.filter((r) => r.path === "/leases/export");
    expect(exports.length).toBeGreaterThan(0);
    expect(exports.every((r) => r.query.getAll("primaryLeaseStatusIDs[]").join() === "2")).toBe(
      true,
    );
    expect(fake.requestCount(`/leases/${lease4D.leaseID}/tenants`)).toBe(0);
    expect(fake.requests.some((r) => /^\/tenants\/\d+$/.test(r.path))).toBe(false);
  });

  it("an incremental pass reads every status since the cursor and removes ended memberships", async () => {
    const w = world();
    const [lease1A, lease2C, lease3B] = w.leases;
    if (!lease1A || !lease2C || !lease3B) throw new Error("world");
    const { fake, pull } = await start(w);
    const full = await pull("resident");
    const cursor = full.at(-1)?.cursor ?? null;
    expect(cursor).toEqual({ modifiedSince: "2026-11-01 12:00:00" });

    fake.advance(2 * DAY);
    lease2C.primaryLeaseStatusID = 3;
    fake.touch(lease2C);
    const [, jordan] = lease1A.tenants;
    if (jordan) jordan.isActive = false;
    fake.touch(lease1A);
    const before = fake.requests.length;
    const pages = await pull("resident", "incremental", cursor);

    const exportRequest = fake.requests.slice(before).find((r) => r.path === "/leases/export");
    expect(exportRequest?.query.get("dateTimeModifiedMin")).toBe("2026-10-31 12:00:00");
    expect(exportRequest?.query.has("primaryLeaseStatusIDs[]")).toBe(false);
    expect(records(pages).map((r) => [r.externalId, r.firstName])).toEqual([
      [`${lease1A.leaseID}:5000`, "Avery"],
      [`${lease3B.leaseID}:5003`, "Sam"],
      [`${w.leases[3]?.leaseID}:5004`, "Riley"],
    ]);
    expect(deleted(pages)).toEqual([`${lease1A.leaseID}:5001`, `${lease2C.leaseID}:5002`]);
    expect(fake.requests.slice(before).filter((r) => /^\/tenants\/\d+$/.test(r.path))).toHaveLength(
      3,
    );
    expect(pages.at(-1)?.cursor).toEqual({ modifiedSince: "2026-11-03 12:00:00" });
  });
});

describe("RentvineConnector properties and units", () => {
  it("joins the address, falls back to it for a missing name, and reports inactive ones gone", async () => {
    const w = world();
    w.properties.push(
      {
        propertyID: 200,
        name: null,
        address: "42 Birch Ln",
        address2: null,
        city: "Springfield",
        stateID: "IL",
        postalCode: "62704",
        isActive: true,
        dateTimeModified: "2026-11-02 08:00:00",
      },
      {
        propertyID: 201,
        name: "Cedar Row",
        address: "7 Cedar Row",
        address2: null,
        city: "Springfield",
        stateID: "IL",
        postalCode: "62702",
        isActive: false,
        dateTimeModified: "2026-10-01 08:00:00",
      },
    );
    const first = w.properties[0];
    if (first) first.address2 = "Unit 2";
    const { pull } = await start(w, 1);
    const pages = await pull("property");
    expect(records(pages)).toEqual([
      {
        entity: "property",
        externalId: "100",
        name: "Maple Court",
        address: "100 Maple St, Unit 2, Springfield, IL 62701",
      },
      {
        entity: "property",
        externalId: "200",
        name: "42 Birch Ln",
        address: "42 Birch Ln, Springfield, IL 62704",
      },
    ]);
    expect(deleted(pages)).toEqual(["201"]);
    expect(pages.map((p) => p.cursor)).toEqual([
      null,
      null,
      null,
      { modifiedSince: "2026-11-02 08:00:00" },
    ]);
  });

  it("labels a unit with its name, else its address, under its property", async () => {
    const w = world();
    const [first, second] = w.units;
    if (!first || !second) throw new Error("world");
    first.name = null;
    second.isActive = false;
    const { pull } = await start(w);
    const pages = await pull("unit");
    expect(records(pages).map((u) => [u.externalId, u.propertyExternalId, u.label])).toEqual([
      [String(first.unitID), "100", "100 Maple St"],
      ["1002", "100", "3B"],
      ["1003", "100", "4D"],
    ]);
    expect(deleted(pages)).toEqual([String(second.unitID)]);
  });

  it("keeps the stored cursor when an incremental pass finds nothing", async () => {
    const { fake, pull } = await start(world());
    const pages = await pull("unit", "incremental", { modifiedSince: "2026-11-05 00:00:00" });
    expect(records(pages)).toEqual([]);
    expect(pages.at(-1)?.cursor).toEqual({ modifiedSince: "2026-11-05 00:00:00" });
    expect(fake.requests.at(-1)?.query.get("dateTimeModifiedMin")).toBe("2026-11-04 00:00:00");
  });
});

describe("RentvineConnector work orders", () => {
  it("snapshots only Pending, Open and On Hold statuses, and only shared, external orders", async () => {
    const w = world();
    const base = w.workOrders[0];
    if (!base) throw new Error("world");
    w.workOrders.push(
      { ...base, workOrderID: 30001, workOrderStatusID: 2 },
      { ...base, workOrderID: 30002, workOrderStatusID: 3 },
      { ...base, workOrderID: 30003, workOrderStatusID: 4 },
      { ...base, workOrderID: 30004, workOrderStatusID: 5, priorityID: 3 },
      { ...base, workOrderID: 30005, isInternal: true },
      { ...base, workOrderID: 30006, isSharedWithTenant: false },
      { ...base, workOrderID: 30007, unitID: null },
      { ...base, workOrderID: 30008, workOrderStatusID: 9 },
    );
    const { fake, pull } = await start(w);
    const pages = await pull("work_order");
    const queried = fake.requests
      .filter((r) => r.path === "/maintenance/work-orders")
      .map((r) => r.query.get("workOrderStatusID"));
    expect(queried).toEqual(["1", "9", "4", "5"]);
    const orders = records(pages);
    expect(orders.map((o) => o.externalId)).toEqual(["20000", "20001", "30008", "30003", "30004"]);
    expect(orders.find((o) => o.externalId === "20001")).toMatchObject({
      status: "assigned",
      priority: "emergency",
      title: "No heat",
      description: "No heat\nRadiator cold.",
    });
    expect(orders.find((o) => o.externalId === "30004")?.priority).toBe("urgent");
    expect(pages.every((p) => p.cursor === null && p.deleted.length === 0)).toBe(true);
  });

  it.each([
    [{ workOrderStatusID: 2 }, "resolved"],
    [{ workOrderStatusID: 3 }, "canceled"],
    [{ workOrderStatusID: 5 }, "open"],
    [{ workOrderStatusID: 4 }, "open"],
    [{ isSharedWithTenant: false }, "hidden"],
    [{ isInternal: true }, "hidden"],
    [{ unitID: null }, "hidden"],
    [{}, "open"],
  ] as const)("reports a vanished order with %j as %s", async (patch, outcome) => {
    const w = world();
    const order = w.workOrders[0];
    if (!order) throw new Error("world");
    Object.assign(order, patch);
    const { connector } = await start(w);
    expect(await connector.workOrderOutcome(ctx(), String(order.workOrderID))).toBe(outcome);
  });

  it("reads Rentvine's 400 not-found and a 404 as not_found, a 403 as hidden, and rethrows a 5xx", async () => {
    const { fake, connector } = await start(world());
    expect(await connector.workOrderOutcome(ctx(), "99999")).toBe("not_found");
    fake.fail("/maintenance/work-orders/20000", { status: 404 });
    expect(await connector.workOrderOutcome(ctx(), "20000")).toBe("not_found");
    fake.fail("/maintenance/work-orders/20000", { status: 403 });
    expect(await connector.workOrderOutcome(ctx(), "20000")).toBe("hidden");
    fake.fail("/maintenance/work-orders/20000", { status: 502 });
    expect((await rejection(connector.workOrderOutcome(ctx(), "20000"))).kind).toBe("unavailable");
  });
});

describe("RentvineConnector paging", () => {
  it("reaches the end of an export when Rentvine caps the page size below the one asked for", async () => {
    const { fake, pull } = await start(world());
    const all = records(await pull("unit"));
    expect(all.length).toBeGreaterThan(1);
    fake.pageSizeCap = 1;
    expect(records(await pull("unit"))).toEqual(all);
  });

  it("fails a pull whose pages repeat rather than end it early", async () => {
    const { fake, pull } = await start(world());
    fake.pageSizeCap = 1;
    fake.ignorePage = true;
    const err = await rejection(pull("unit"));
    expect(err.kind).toBe("invalid");
  });

  it('ends the feed on Rentvine\'s explicit "null" next page', async () => {
    const { fake, pull } = await start(world());
    expect(records(await pull("work_order")).length).toBeGreaterThan(1);
    fake.pageSizeCap = 1;
    fake.nextPageHeader = "null";
    expect(records(await pull("work_order"))).toHaveLength(1);
  });

  it("fails a pull whose next-page header is not a page after this one", async () => {
    const { fake, pull } = await start(world());
    fake.pageSizeCap = 1;
    for (const header of ["0", "1", "abc", ""]) {
      fake.nextPageHeader = header;
      expect((await rejection(pull("work_order"))).kind).toBe("invalid");
    }
  });

  it("keeps paging when the next-page header is absent and ends on an empty page", async () => {
    const { fake, pull } = await start(world());
    const all = records(await pull("work_order"));
    expect(all.length).toBeGreaterThan(1);
    fake.pageSizeCap = 1;
    fake.nextPageHeader = null;
    expect(records(await pull("work_order"))).toEqual(all);
  });
});

describe("RentvineConnector wire validation", () => {
  it("names the path, never the body, when a response does not match", async () => {
    const { fake, pull } = await start(world());
    fake.fail("/properties/export", {
      status: 200,
      body: [{ property: { propertyID: 1, name: "Avery Quinn", dateTimeModified: "soon" } }],
    });
    const err = await rejection(pull("property"));
    expect(err.kind).toBe("invalid");
    expect(err.message).toBe("/properties/export response did not match the expected shape");
  });
});

describe("seedFromWorld", () => {
  it("serves the simulation WORLD through the connector unchanged", async () => {
    const { pull } = await start(
      seedFromWorld({
        properties: [{ ...WORLD.property, units: WORLD.units }],
        residents: WORLD.residents,
        openWorkOrders: WORLD.openWorkOrders,
      }),
    );
    expect(records(await pull("unit")).map((u) => u.label)).toEqual([...WORLD.units]);
    expect(
      records(await pull("resident")).map((r) => [r.name, r.firstName, r.phones[0]?.raw]),
    ).toEqual(WORLD.residents.map((r) => [r.name, r.firstName, r.phone]));
    expect(records(await pull("work_order")).map((o) => [o.title, o.priority])).toEqual(
      WORLD.openWorkOrders.map((o) => [o.title, o.priority]),
    );
  });
});

describe("seedFromWorld stability", () => {
  const world = {
    properties: [
      { name: "Oak", address: "1 Oak St", units: ["1", "2", "3"] },
      { name: "Elm", address: "2 Elm St", units: ["1"] },
    ],
    residents: [
      { name: "Ana Ruiz", property: "Oak", unit: "1", phone: "+18435550101" },
      { name: "Ben Ruiz", property: "Oak", unit: "1", phone: "+18435550102" },
      { name: "Cy Moss", property: "Elm", unit: "1", phone: null },
    ],
    openWorkOrders: [
      { property: "Oak", unit: "2", title: "Fix tap", description: "Drips.", priority: "routine" },
      { property: "Elm", unit: "1", title: "No heat", description: "Cold.", priority: "emergency" },
    ],
  };

  it("builds the same ids for the same input", () => {
    expect(seedFromWorld(world)).toEqual(seedFromWorld(world));
    expect(seedFromWorld(structuredClone(world))).toEqual(seedFromWorld(world));
  });

  it("gives each occupied unit one lease holding its residents, open orders, and one stamp", () => {
    const seeded = seedFromWorld(world, "2026-01-02 03:04:05");
    const unitName = new Map(seeded.units.map((u) => [u.unitID, `${u.propertyID}:${u.name}`]));
    const contactName = new Map(seeded.contacts.map((c) => [c.contactID, c.name]));
    expect(
      seeded.leases.map((lease) => [
        unitName.get(lease.unitID ?? -1),
        lease.tenants.map((t) => [contactName.get(t.contactID), t.isPrimary]),
      ]),
    ).toEqual([
      [
        "100:1",
        [
          ["Ana Ruiz", true],
          ["Ben Ruiz", false],
        ],
      ],
      ["101:1", [["Cy Moss", true]]],
    ]);
    const statusName = new Map(seeded.statuses.map((s) => [s.workOrderStatusID, s.name]));
    expect(seeded.workOrders.map((o) => statusName.get(o.workOrderStatusID))).toEqual([
      "Open",
      "Open",
    ]);
    const stamps = [
      ...seeded.properties,
      ...seeded.units,
      ...seeded.leases,
      ...seeded.workOrders,
    ].map((row) => row.dateTimeModified);
    expect(new Set(stamps)).toEqual(new Set(["2026-01-02 03:04:05"]));
  });
});
