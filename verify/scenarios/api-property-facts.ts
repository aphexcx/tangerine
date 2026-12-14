import assert from "node:assert/strict";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

type Facts = Record<string, unknown> & { propertyId: string; updatedAt: string };
type FactsRow = { property_id: string; data: string; updated_at: number };

export const apiPropertyFacts: Scenario = {
  name: "api-property-facts",
  summary:
    "An operator reads and replaces a property's structured facts through HTTP and MCP; each write replaces the one stored row, invalid facts are rejected, facts stay per property and are removed with it, and another tenant cannot reach them on either transport.",
  proves: [
    "api.property-facts.get",
    "mcp.property-facts.get",
    "api.property-facts.put",
    "mcp.property-facts.put",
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
    const rows = (): Facts[] =>
      cell.query<FactsRow>("select * from property_facts order by property_id").map((row) => ({
        ...(JSON.parse(row.data) as Record<string, unknown>),
        propertyId: row.property_id,
        updatedAt: new Date(row.updated_at).toISOString(),
      }));
    const stored = (propertyId: string) => rows().find((r) => r.propertyId === propertyId);
    const home = world.propertyId;
    const path = `/properties/${home}/facts`;
    const notFound = { rpc: -32000, code: "not_found", status: 404, fields: null };
    const weekday = [{ open: "09:00", close: "17:00" }];

    const before = {
      http: (await as(cell.apiKey, "GET", path)).status,
      mcp: await cell.mcpRejection("property_facts_get", { propertyId: home }),
    };
    assert.deepEqual(before, { http: 404, mcp: notFound });

    const first = {
      officeHours: {
        monday: weekday,
        tuesday: weekday,
        wednesday: weekday,
        thursday: weekday,
        friday: weekday,
        saturday: [{ open: "10:00", close: "14:00" }],
        sunday: [],
        closures: ["2026-07-04"],
      },
      petPolicy: {
        kinds: ["dogs", "cats"],
        limit: 2,
        fees: [{ name: "Pet rent", amount: 35, frequency: "monthly" }],
        text: "Up to two pets per home.",
      },
      parking: "One assigned space per home.",
      utilitiesIncluded: ["water", "trash"],
      applicationFee: 50,
      applicationLink: "https://homes.example.com/apply",
      fees: [{ name: "Admin fee", amount: 150, frequency: "one_time", mandatory: true }],
      amenities: ["pool", "gym"],
      tours: "Tours run on weekdays.",
      leasingContact: {
        name: "Leasing office",
        phone: "+15550100900",
        email: "leasing@example.com",
      },
    };
    const putHttp = await cell.api<Facts>("PUT", path, first);
    assert.deepEqual(stored(home), putHttp);
    assert.deepEqual(putHttp, {
      ...first,
      freshnessDays: 7,
      propertyId: home,
      updatedAt: putHttp.updatedAt,
    });
    assert.deepEqual(await cell.mcp("property_facts_get", { propertyId: home }), putHttp);

    const second = {
      ...first,
      freshnessDays: 14,
      officeHours: null,
      petPolicy: null,
      fees: [],
      amenities: ["pool"],
      leasingContact: null,
    };
    const putMcp = await cell.mcp<Facts>("property_facts_put", { propertyId: home, ...second });
    assert.deepEqual(stored(home), putMcp);
    assert.deepEqual(putMcp, { ...second, propertyId: home, updatedAt: putMcp.updatedAt });
    assert.ok(putMcp.updatedAt > putHttp.updatedAt);
    assert.deepEqual(await cell.api("GET", path), putMcp);
    assert.equal(rows().length, 1);

    const backwards = await as(cell.apiKey, "PUT", path, {
      ...first,
      officeHours: { ...first.officeHours, monday: [{ open: "17:00", close: "09:00" }] },
    });
    const badLink = await cell.mcpRejection("property_facts_put", {
      propertyId: home,
      ...first,
      applicationLink: "not a link",
    });
    assert.equal(backwards.status, 422);
    const backwardsError = (
      backwards.body as { error: { code: string; details: { path: (string | number)[] }[] } }
    ).error;
    assert.equal(backwardsError.code, "validation_error");
    assert.deepEqual(
      backwardsError.details.map((d) => d.path.join(".")),
      ["officeHours.monday.0"],
    );
    assert.deepEqual(badLink, {
      rpc: -32602,
      code: "validation_error",
      status: null,
      fields: ["applicationLink"],
    });
    assert.deepEqual(stored(home), putMcp);
    const reset = await cell.mcp<Facts>("property_facts_put", { propertyId: home, ...first });
    assert.deepEqual(stored(home), reset);
    assert.deepEqual(reset, {
      ...first,
      freshnessDays: 7,
      propertyId: home,
      updatedAt: reset.updatedAt,
    });

    const annex = await cell.api<{ id: string }>("POST", "/properties", {
      name: "Maple Court Annex",
      address: "102 Example Street, Springfield",
    });
    const annexPath = `/properties/${annex.id}/facts`;
    assert.equal((await as(cell.apiKey, "GET", annexPath)).status, 404);
    await cell.api("PUT", annexPath, { ...second, parking: "Street parking only." });
    assert.equal(stored(annex.id)?.parking, "Street parking only.");
    assert.equal(stored(home)?.parking, first.parking);

    const settled = rows();
    const foreignHttp = {
      get: (await as(other.apiKey, "GET", path)).status,
      put: (await as(other.apiKey, "PUT", path, second)).status,
    };
    assert.deepEqual(foreignHttp, { get: 404, put: 404 });
    const foreignMcp = {
      get: await cell.mcpRejection("property_facts_get", { propertyId: home }, other.apiKey),
      put: await cell.mcpRejection(
        "property_facts_put",
        { propertyId: home, ...second },
        other.apiKey,
      ),
    };
    assert.deepEqual(foreignMcp, { get: notFound, put: notFound });
    assert.deepEqual(rows(), settled);

    const removed = await as(cell.apiKey, "DELETE", `/properties/${annex.id}`);
    assert.equal(removed.status, 204);
    assert.equal(stored(annex.id), undefined);
    assert.deepEqual(stored(home), reset);

    const view = ({ propertyId: _p, updatedAt: _u, ...rest }: Facts) => rest;
    observe("property-facts", {
      before,
      afterHttp: view(putHttp),
      afterMcp: view(putMcp),
      afterMcpReset: view(reset),
      rejections: { backwards: backwards.status, badLink },
      foreignHttp,
      foreignMcp,
      annexRemoved: stored(annex.id) === undefined,
    });
  },
};
