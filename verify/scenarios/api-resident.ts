import assert from "node:assert/strict";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

type Resident = {
  id: string;
  orgId: string;
  unitId: string | null;
  name: string;
  firstName?: string | null;
  phone: string | null;
  email: string | null;
  createdAt: string;
  updatedAt: string;
};

type ResidentRow = {
  id: string;
  org_id: string;
  unit_id: string | null;
  name: string;
  first_name: string | null;
  phone: string | null;
  email: string | null;
  created_at: number;
  updated_at: number;
};

type Page = { items: Resident[]; nextCursor: string | null };

export const apiResident: Scenario = {
  name: "api-resident",
  summary:
    "An operator creates, lists, reads, updates and deletes residents through HTTP and MCP; every change matches the stored row, units must belong to the organization, another tenant cannot reach them, and delete keeps the resident's work order with no resident.",
  proves: [
    "api.resident.create",
    "mcp.resident.create",
    "api.resident.list",
    "mcp.resident.list",
    "api.resident.get",
    "mcp.resident.get",
    "api.resident.update",
    "mcp.resident.update",
    "api.resident.delete",
    "mcp.resident.delete",
  ],
  line: { kind: "legacy" },
  world: ["openWorkOrder"],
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
    const rows = () =>
      cell.query<ResidentRow>("select * from residents order by created_at desc, id desc");
    const stored = (id: string): Resident | undefined => {
      const row = rows().find((r) => r.id === id);
      return (
        row && {
          id: row.id,
          orgId: row.org_id,
          unitId: row.unit_id,
          name: row.name,
          firstName: row.first_name,
          phone: row.phone,
          email: row.email,
          createdAt: new Date(row.created_at).toISOString(),
          updatedAt: new Date(row.updated_at).toISOString(),
        }
      );
    };
    const workOrderResident = () =>
      cell.query<{ resident_id: string | null }>("select resident_id from work_orders")[0]
        ?.resident_id;

    const lee = await cell.api<Resident>("POST", "/residents", {
      name: "Lee Park",
      phone: "+15550100401",
      email: "lee@example.com",
      unitId: world.units["1A"],
    });
    assert.deepEqual(stored(lee.id), lee);
    assert.equal(lee.orgId, world.orgId);
    const rae = await cell.mcp<Resident>("resident_create", { name: "Rae Moss" });
    assert.deepEqual(stored(rae.id), rae);
    assert.deepEqual([rae.unitId, rae.phone, rae.email], [null, null, null]);

    const foreignUnit = await as(other.apiKey, "POST", "/residents", {
      name: "Intruder",
      unitId: world.units["1A"],
    });
    assert.equal(foreignUnit.status, 422);
    assert.deepEqual(
      (foreignUnit.body as { error: { code: string; details: { path: string[] }[] } }).error.code,
      "validation_error",
    );
    assert.deepEqual(
      (foreignUnit.body as { error: { details: { path: string[] }[] } }).error.details.map(
        (d) => d.path,
      ),
      [["unitId"]],
    );
    const foreignUnitMcp = await cell.mcpRejection(
      "resident_create",
      { name: "Intruder", unitId: world.units["1A"] },
      other.apiKey,
    );
    assert.deepEqual(foreignUnitMcp, {
      rpc: -32602,
      code: "validation_error",
      status: null,
      fields: ["unitId"],
    });
    assert.equal(rows().length, 4);

    const ids = rows()
      .filter((r) => r.org_id === world.orgId)
      .map((r) => r.id);
    assert.deepEqual(
      new Set(ids),
      new Set([rae.id, lee.id, world.residents.sam, world.residents.dana]),
    );
    const first = await cell.api<Page>("GET", "/residents?limit=3");
    assert.deepEqual(
      first.items.map((r) => r.id),
      ids.slice(0, 3),
    );
    assert.ok(first.nextCursor);
    const rest = await cell.mcp<Page>("resident_list", { limit: 3, cursor: first.nextCursor });
    assert.deepEqual(
      rest.items.map((r) => r.id),
      ids.slice(3),
    );
    assert.equal(rest.nextCursor, null);
    for (const item of [...first.items, ...rest.items]) assert.deepEqual(item, stored(item.id));
    const inUnit = await cell.mcp<Page>("resident_list", { unitId: world.units["1A"] });
    assert.deepEqual(inUnit, { items: [stored(lee.id)], nextCursor: null });
    const inProperty = await cell.api<Page>("GET", `/residents?propertyId=${world.propertyId}`);
    const inPropertyIds = new Set([lee.id, world.residents.sam, world.residents.dana]);
    assert.deepEqual(
      inProperty.items.map((r) => r.id),
      ids.filter((id) => inPropertyIds.has(id)),
    );

    assert.deepEqual(await cell.mcp<Resident>("resident_get", { id: lee.id }), lee);
    assert.deepEqual(await cell.api<Resident>("GET", `/residents/${rae.id}`), rae);

    const leeMoved = await cell.api<Resident>("PATCH", `/residents/${lee.id}`, {
      unitId: world.units["2B"],
      email: null,
    });
    assert.deepEqual(stored(lee.id), leeMoved);
    assert.deepEqual(
      { ...leeMoved, updatedAt: lee.updatedAt },
      { ...lee, unitId: world.units["2B"], email: null },
    );
    const raeUpdated = await cell.mcp<Resident>("resident_update", {
      id: rae.id,
      phone: "+15550100402",
    });
    assert.deepEqual(stored(rae.id), raeUpdated);
    assert.deepEqual(
      { ...raeUpdated, updatedAt: rae.updatedAt },
      { ...rae, phone: "+15550100402" },
    );
    const empty = await as(cell.apiKey, "PATCH", `/residents/${rae.id}`, {});
    assert.equal(empty.status, 422);
    const mcpEmpty = await cell.mcpRejection("resident_update", { id: rae.id });
    assert.deepEqual(mcpEmpty, {
      rpc: -32602,
      code: "validation_error",
      status: null,
      fields: [""],
    });
    const badUnit = await cell.mcpRejection("resident_update", {
      id: rae.id,
      unitId: "00000000-0000-4000-8000-000000000001",
    });
    assert.deepEqual(badUnit, {
      rpc: -32602,
      code: "validation_error",
      status: null,
      fields: ["unitId"],
    });
    assert.deepEqual(stored(rae.id), raeUpdated);

    const foreign = {
      get: await as(other.apiKey, "GET", `/residents/${lee.id}`),
      update: await as(other.apiKey, "PATCH", `/residents/${lee.id}`, { name: "Taken" }),
      remove: await as(other.apiKey, "DELETE", `/residents/${lee.id}`),
      list: await as(other.apiKey, "GET", "/residents"),
    };
    assert.equal(foreign.get.status, 404);
    assert.equal(foreign.update.status, 404);
    assert.equal(foreign.remove.status, 404);
    assert.deepEqual(foreign.list, { status: 200, body: { items: [], nextCursor: null } });
    const notFound = { rpc: -32000, code: "not_found", status: 404, fields: null };
    const foreignMcp = {
      get: await cell.mcpRejection("resident_get", { id: lee.id }, other.apiKey),
      update: await cell.mcpRejection(
        "resident_update",
        { id: lee.id, name: "Taken" },
        other.apiKey,
      ),
      remove: await cell.mcpRejection("resident_delete", { id: lee.id }, other.apiKey),
    };
    assert.deepEqual(foreignMcp, { get: notFound, update: notFound, remove: notFound });
    assert.deepEqual(await cell.mcp("resident_list", {}, other.apiKey), {
      items: [],
      nextCursor: null,
    });
    assert.deepEqual(stored(lee.id), leeMoved);

    const sam = world.residents.sam;
    assert.equal(workOrderResident(), sam);
    const preview = await as(cell.apiKey, "DELETE", `/residents/${sam}?dry_run=true`);
    assert.deepEqual(preview, {
      status: 200,
      body: {
        dryRun: true,
        operation: "resident.delete",
        plan: { resident: { id: sam, name: "Sam Okafor" } },
      },
    });
    assert.ok(stored(sam));
    const removed = await as(cell.apiKey, "DELETE", `/residents/${sam}`);
    assert.equal(removed.status, 204);
    assert.equal(stored(sam), undefined);
    assert.equal(workOrderResident(), null);
    assert.equal(cell.query<{ n: number }>("select count(*) as n from work_orders")[0]?.n, 1);

    await cell.mcp("resident_delete", { id: rae.id });
    assert.equal(stored(rae.id), undefined);
    const mcpGone = await cell.mcpRejection("resident_get", { id: rae.id });
    assert.deepEqual(mcpGone, { rpc: -32000, code: "not_found", status: 404, fields: null });

    assert.deepEqual(new Set(rows().map((r) => r.id)), new Set([lee.id, world.residents.dana]));

    const view = ({ id, orgId, unitId, createdAt: _c, updatedAt: _u, ...rest }: Resident) => ({
      resident: id === lee.id ? "lee" : id === rae.id ? "rae" : "seeded",
      tenant: orgId === world.orgId ? "operator" : "other",
      unit: Object.entries(world.units).find(([, value]) => value === unitId)?.[0] ?? null,
      ...rest,
    });
    observe("resident", {
      created: [view(lee), view(rae)],
      updated: [view(leeMoved), view(raeUpdated)],
      status: {
        foreignUnit: foreignUnit.status,
        emptyUpdate: empty.status,
        foreignGet: foreign.get.status,
        foreignUpdate: foreign.update.status,
        foreignDelete: foreign.remove.status,
        delete: removed.status,
      },
      mcp: {
        emptyUpdate: mcpEmpty,
        badUnit,
        getAfterDelete: mcpGone,
        foreignUnit: foreignUnitMcp,
        foreign: foreignMcp,
      },
      workOrderResidentAfterDelete: workOrderResident(),
    });
  },
};
