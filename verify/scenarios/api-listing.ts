import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

type ListingInput = {
  label: string;
  unitId: string | null;
  bedrooms: number;
  bathrooms: number;
  squareFeet: number | null;
  rentMin: number;
  rentMax: number | null;
  deposit: number | null;
  availableDate: string | null;
  availableCount: number;
  leaseLengths: number[];
  special: { text: string; endsOn: string } | null;
  status: "available" | "pending" | "off";
  source: "manual" | "import" | "connector";
};

type Listing = ListingInput & {
  id: string;
  propertyId: string;
  updatedAt: string;
  confirmedAt: string;
};

type ListingRow = {
  id: string;
  property_id: string;
  unit_id: string | null;
  data: string;
  updated_at: number;
  confirmed_at: number;
};

export const apiListing: Scenario = {
  name: "api-listing",
  summary:
    "An operator lists, reads, creates, replaces, deletes and bulk-replaces a property's listings through HTTP and MCP; every change matches the stored rows, invalid listings are rejected, and another tenant cannot reach them on either transport.",
  proves: [
    "api.listing.list",
    "mcp.listing.list",
    "api.listing.get",
    "mcp.listing.get",
    "api.listing.create",
    "mcp.listing.create",
    "api.listing.update",
    "mcp.listing.update",
    "api.listing.delete",
    "mcp.listing.delete",
    "api.listing.replace-all",
    "mcp.listing.replace-all",
  ],
  line: { kind: "legacy" },
  async run({ cell, world, observe }) {
    const other = JSON.parse(await cell.cli(["org", "create", "--name", "Birch Lane Rentals"])) as {
      orgId: string;
      apiKey: string;
    };
    const as = async (key: string, method: string, path: string, body?: unknown) => {
      const response = await fetch(`${cell.url}/v1${path}`, {
        method,
        headers: {
          host: PUBLIC_HOST,
          authorization: `Bearer ${key}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, body: text ? (JSON.parse(text) as unknown) : null };
    };
    const home = world.propertyId;
    const base = `/properties/${home}/listings`;
    const rows = (): Listing[] =>
      cell
        .query<ListingRow>("select * from listings where property_id = ? order by id", home)
        .map((row) => ({
          ...(JSON.parse(row.data) as ListingInput),
          id: row.id,
          propertyId: row.property_id,
          unitId: row.unit_id,
          updatedAt: new Date(row.updated_at).toISOString(),
          confirmedAt: new Date(row.confirmed_at).toISOString(),
        }));
    const stored = (id: string) => rows().find((l) => l.id === id);
    const data = ({ id: _i, propertyId: _p, updatedAt: _u, confirmedAt: _c, ...rest }: Listing) =>
      rest;
    const validation = { rpc: -32602, code: "validation_error", status: null, fields: null };
    const notFound = { rpc: -32000, code: "not_found", status: 404, fields: null };

    const twoBed: ListingInput = {
      label: "Two bedroom, two bath",
      unitId: world.units["1A"] ?? null,
      bedrooms: 2,
      bathrooms: 2,
      squareFeet: 950,
      rentMin: 1850,
      rentMax: null,
      deposit: 500,
      availableDate: "2026-04-01",
      availableCount: 1,
      leaseLengths: [12],
      special: null,
      status: "available",
      source: "manual",
    };
    const studio: ListingInput = {
      label: "Studio",
      unitId: null,
      bedrooms: 0,
      bathrooms: 1,
      squareFeet: null,
      rentMin: 1200,
      rentMax: 1300,
      deposit: null,
      availableDate: null,
      availableCount: 2,
      leaseLengths: [6, 12],
      special: { text: "First month free", endsOn: "2026-04-30" },
      status: "pending",
      source: "manual",
    };

    const a = await cell.api<Listing>("POST", base, twoBed);
    assert.deepEqual(stored(a.id), a);
    assert.deepEqual(data(a), twoBed);
    assert.equal(a.propertyId, home);
    const b = await cell.mcp<Listing>("listing_create", { propertyId: home, ...studio });
    assert.deepEqual(stored(b.id), b);
    assert.deepEqual(data(b), studio);

    const annex = await cell.api<{ id: string }>("POST", "/properties", {
      name: "Maple Court Annex",
      address: "102 Example Street, Springfield",
    });
    const annexUnit = await cell.api<{ id: string }>("POST", `/properties/${annex.id}/units`, {
      label: "9A",
    });
    const rentInverted = await as(cell.apiKey, "POST", base, { ...studio, rentMax: 1100 });
    const wrongUnit = await as(cell.apiKey, "POST", base, { ...twoBed, unitId: annexUnit.id });
    const endedSpecial = await cell.mcpRejection("listing_create", {
      propertyId: home,
      ...studio,
      special: { text: "Winter offer", endsOn: "2026-01-31" },
    });
    for (const rejected of [rentInverted, wrongUnit]) {
      assert.equal(rejected.status, 422);
      assert.equal((rejected.body as { error: { code: string } }).error.code, "validation_error");
    }
    assert.deepEqual(endedSpecial, validation);
    assert.equal(rows().length, 2);

    const listedApi = await cell.api<{ items: Listing[] }>("GET", base);
    assert.deepEqual(listedApi, { items: rows() });
    assert.deepEqual(await cell.mcp("listing_list", { propertyId: home }), listedApi);
    assert.deepEqual(await cell.mcp("listing_get", { propertyId: home, listingId: a.id }), a);
    assert.deepEqual(await cell.api("GET", `${base}/${b.id}`), b);

    const aRaised = await cell.api<Listing>("PUT", `${base}/${a.id}`, { ...twoBed, rentMin: 1900 });
    assert.deepEqual(stored(a.id), aRaised);
    assert.deepEqual(data(aRaised), { ...twoBed, rentMin: 1900 });
    assert.ok(aRaised.updatedAt > a.updatedAt);
    const bConfirmed = await cell.mcp<Listing>("listing_update", {
      propertyId: home,
      listingId: b.id,
      ...studio,
    });
    assert.deepEqual(stored(b.id), bConfirmed);
    assert.equal(bConfirmed.updatedAt, b.updatedAt);
    assert.ok(bConfirmed.confirmedAt > b.confirmedAt);
    assert.deepEqual(data(bConfirmed), studio);

    const c = await cell.api<Listing>("POST", base, { ...studio, label: "Loft" });
    await cell.mcp("listing_delete", { propertyId: home, listingId: c.id });
    assert.equal(stored(c.id), undefined);
    const goneMcp = await cell.mcpRejection("listing_get", { propertyId: home, listingId: c.id });
    assert.deepEqual(goneMcp, notFound);
    const deleted = await as(cell.apiKey, "DELETE", `${base}/${b.id}`);
    assert.equal(deleted.status, 204);
    assert.equal(stored(b.id), undefined);
    assert.equal((await as(cell.apiKey, "GET", `${base}/${b.id}`)).status, 404);

    const stale = await cell.api<Listing>("POST", base, { ...studio, label: "Garden unit" });
    const penthouseId = randomUUID();
    const penthouse: ListingInput = {
      ...twoBed,
      label: "Penthouse",
      unitId: null,
      bedrooms: 3,
      rentMin: 3200,
      availableDate: "2026-05-01",
    };
    const replaced = await cell.api<{ items: Listing[] }>("PUT", base, {
      items: [
        { id: a.id, ...data(aRaised) },
        { id: penthouseId, ...penthouse },
      ],
    });
    assert.deepEqual(replaced, { items: rows() });
    assert.deepEqual(new Set(rows().map((l) => l.id)), new Set([a.id, penthouseId]));
    assert.equal(stored(stale.id), undefined);
    assert.equal(stored(a.id)?.updatedAt, aRaised.updatedAt);
    assert.deepEqual(data(stored(penthouseId) as Listing), penthouse);

    const before = rows();
    const duplicateIds = await cell.mcpRejection("listing_replace_all", {
      propertyId: home,
      items: [
        { id: penthouseId, ...penthouse },
        { id: penthouseId, ...penthouse, label: "Penthouse copy" },
      ],
    });
    assert.deepEqual(duplicateIds, validation);
    assert.deepEqual(rows(), before);
    const replacedMcp = await cell.mcp<{ items: Listing[] }>("listing_replace_all", {
      propertyId: home,
      items: [{ id: penthouseId, ...penthouse, status: "off" }],
    });
    assert.deepEqual(replacedMcp, { items: rows() });
    assert.deepEqual(
      rows().map((l) => [l.id, l.status]),
      [[penthouseId, "off"]],
    );

    const settled = rows();
    const foreignHttp = {
      list: (await as(other.apiKey, "GET", base)).status,
      get: (await as(other.apiKey, "GET", `${base}/${penthouseId}`)).status,
      create: (await as(other.apiKey, "POST", base, studio)).status,
      update: (await as(other.apiKey, "PUT", `${base}/${penthouseId}`, studio)).status,
      remove: (await as(other.apiKey, "DELETE", `${base}/${penthouseId}`)).status,
      replaceAll: (await as(other.apiKey, "PUT", base, { items: [] })).status,
    };
    assert.deepEqual(foreignHttp, {
      list: 404,
      get: 404,
      create: 404,
      update: 404,
      remove: 404,
      replaceAll: 404,
    });
    const target = { propertyId: home, listingId: penthouseId };
    const foreignMcp = {
      list: await cell.mcpRejection("listing_list", { propertyId: home }, other.apiKey),
      get: await cell.mcpRejection("listing_get", target, other.apiKey),
      create: await cell.mcpRejection(
        "listing_create",
        { propertyId: home, ...studio },
        other.apiKey,
      ),
      update: await cell.mcpRejection("listing_update", { ...target, ...studio }, other.apiKey),
      remove: await cell.mcpRejection("listing_delete", target, other.apiKey),
      replaceAll: await cell.mcpRejection(
        "listing_replace_all",
        { propertyId: home, items: [] },
        other.apiKey,
      ),
    };
    assert.deepEqual(foreignMcp, {
      list: notFound,
      get: notFound,
      create: notFound,
      update: notFound,
      remove: notFound,
      replaceAll: notFound,
    });
    assert.deepEqual(rows(), settled);

    const byLabel = (items: Listing[]) =>
      items.map(data).sort((x, y) => x.label.localeCompare(y.label));
    observe("listing", {
      created: byLabel([a, b]),
      raised: data(aRaised),
      replacedHttp: byLabel(replaced.items),
      replacedMcp: byLabel(replacedMcp.items),
      rejections: {
        rentInverted: rentInverted.status,
        wrongUnit: wrongUnit.status,
        endedSpecial,
        duplicateIds,
        deletedHttp: deleted.status,
        getAfterMcpDelete: goneMcp,
      },
      foreignHttp,
      foreignMcp,
    });
  },
};
