import assert from "node:assert/strict";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

type Unit = { id: string; propertyId: string; label: string; createdAt: string };
type UnitRow = { id: string; property_id: string; label: string; created_at: number };

export const apiUnit: Scenario = {
  name: "api-unit",
  summary:
    "An operator creates, lists and relabels units through HTTP and MCP; labels stay unique per property, a unit cannot be changed through another property, and another tenant cannot reach them.",
  proves: [
    "api.unit.create",
    "mcp.unit.create",
    "api.unit.list",
    "mcp.unit.list",
    "api.unit.update",
    "mcp.unit.update",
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
    const rows = (propertyId: string) =>
      cell
        .query<UnitRow>("select * from units where property_id = ? order by label", propertyId)
        .map((row) => ({
          id: row.id,
          propertyId: row.property_id,
          label: row.label,
          createdAt: new Date(row.created_at).toISOString(),
        }));
    const stored = (propertyId: string, id: string) => rows(propertyId).find((u) => u.id === id);
    const home = world.propertyId;
    const before = rows(home);
    assert.deepEqual(
      before.map((u) => u.label),
      ["1A", "2B", "3C"],
    );

    const viaApi = await cell.api<Unit>("POST", `/properties/${home}/units`, { label: "4D" });
    assert.deepEqual(stored(home, viaApi.id), viaApi);
    const viaMcp = await cell.mcp<Unit>("unit_create", { id: home, label: "5E" });
    assert.deepEqual(stored(home, viaMcp.id), viaMcp);
    assert.equal(viaMcp.propertyId, home);

    const duplicate = await as(cell.apiKey, "POST", `/properties/${home}/units`, { label: "2B" });
    assert.equal(duplicate.status, 409);
    const mcpDuplicate = await cell.mcpRejection("unit_create", { id: home, label: "2B" });
    assert.deepEqual(mcpDuplicate, { rpc: -32000, code: "conflict", status: 409, fields: null });
    assert.equal(rows(home).length, 5);

    const listedApi = await cell.api<{ items: Unit[] }>("GET", `/properties/${home}/units`);
    assert.deepEqual(listedApi.items, rows(home));
    assert.deepEqual(await cell.mcp<{ items: Unit[] }>("unit_list", { id: home }), listedApi);

    const renamedApi = await cell.api<Unit>("PATCH", `/properties/${home}/units/${viaApi.id}`, {
      label: "4F",
    });
    assert.deepEqual(stored(home, viaApi.id), renamedApi);
    assert.deepEqual(renamedApi, { ...viaApi, label: "4F" });
    const renamedMcp = await cell.mcp<Unit>("unit_update", {
      id: home,
      unitId: viaMcp.id,
      label: "5G",
    });
    assert.deepEqual(stored(home, viaMcp.id), renamedMcp);
    assert.deepEqual(renamedMcp, { ...viaMcp, label: "5G" });
    const clash = await as(cell.apiKey, "PATCH", `/properties/${home}/units/${viaApi.id}`, {
      label: "1A",
    });
    assert.equal(clash.status, 409);
    assert.deepEqual(stored(home, viaApi.id), renamedApi);

    const annex = await cell.api<{ id: string }>("POST", "/properties", {
      name: "Maple Court Annex",
      address: "102 Example Street, Springfield",
    });
    const annexUnit = await cell.api<Unit>("POST", `/properties/${annex.id}/units`, {
      label: "1A",
    });
    assert.deepEqual(stored(annex.id, annexUnit.id), annexUnit);
    const crossed = await as(cell.apiKey, "PATCH", `/properties/${annex.id}/units/${viaApi.id}`, {
      label: "9Z",
    });
    assert.equal(crossed.status, 404);
    const mcpCrossed = await cell.mcpRejection("unit_update", {
      id: annex.id,
      unitId: viaMcp.id,
      label: "9Z",
    });
    assert.deepEqual(mcpCrossed, { rpc: -32000, code: "not_found", status: 404, fields: null });
    assert.deepEqual(stored(home, viaApi.id), renamedApi);
    assert.deepEqual(stored(home, viaMcp.id), renamedMcp);
    assert.deepEqual(
      rows(annex.id).map((u) => u.label),
      ["1A"],
    );

    const foreign = {
      list: await as(other.apiKey, "GET", `/properties/${home}/units`),
      create: await as(other.apiKey, "POST", `/properties/${home}/units`, { label: "6H" }),
      update: await as(other.apiKey, "PATCH", `/properties/${home}/units/${viaApi.id}`, {
        label: "6H",
      }),
    };
    assert.equal(foreign.list.status, 404);
    assert.equal(foreign.create.status, 404);
    assert.equal(foreign.update.status, 404);
    const notFound = { rpc: -32000, code: "not_found", status: 404, fields: null };
    const foreignMcp = {
      list: await cell.mcpRejection("unit_list", { id: home }, other.apiKey),
      create: await cell.mcpRejection("unit_create", { id: home, label: "6H" }, other.apiKey),
      update: await cell.mcpRejection(
        "unit_update",
        { id: home, unitId: viaApi.id, label: "6H" },
        other.apiKey,
      ),
    };
    assert.deepEqual(foreignMcp, { list: notFound, create: notFound, update: notFound });

    const after = rows(home);
    assert.deepEqual(
      after.map((u) => u.label),
      ["1A", "2B", "3C", "4F", "5G"],
    );
    assert.deepEqual(after.slice(0, 3), before);

    observe("unit", {
      labels: after.map((u) => u.label),
      annex: rows(annex.id).map((u) => u.label),
      status: {
        duplicate: duplicate.status,
        clash: clash.status,
        crossed: crossed.status,
        foreignList: foreign.list.status,
        foreignCreate: foreign.create.status,
        foreignUpdate: foreign.update.status,
      },
      mcp: { duplicate: mcpDuplicate, crossed: mcpCrossed, foreign: foreignMcp },
    });
  },
};
