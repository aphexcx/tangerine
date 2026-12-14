import assert from "node:assert/strict";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

type Property = {
  id: string;
  orgId: string;
  name: string;
  address: string;
  phoneNumber: string | null;
  timezone: string;
  emergencyContactPhone: string | null;
  fireSafetyNoticeEnabled: boolean;
  fireSafetyNoticeText: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
};

type PropertyRow = {
  id: string;
  org_id: string;
  name: string;
  address: string;
  phone_number: string | null;
  timezone: string;
  emergency_contact_phone: string | null;
  fire_safety_notice_enabled: number;
  fire_safety_notice_text: string | null;
  notes: string | null;
  created_at: number;
  updated_at: number;
};

type Page = { items: Property[]; nextCursor: string | null };

export const apiProperty: Scenario = {
  name: "api-property",
  summary:
    "An operator creates, lists, reads, updates and deletes properties through HTTP and MCP; every change matches the stored row, another tenant cannot reach them, and delete previews and then removes the property with its units and documents.",
  proves: [
    "api.property.create",
    "mcp.property.create",
    "api.property.list",
    "mcp.property.list",
    "api.property.get",
    "mcp.property.get",
    "api.property.update",
    "mcp.property.update",
    "api.property.delete",
    "mcp.property.delete",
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
    const rows = () =>
      cell.query<PropertyRow>("select * from properties order by created_at desc, id desc");
    const stored = (id: string): Property | undefined => {
      const row = rows().find((r) => r.id === id);
      return (
        row && {
          id: row.id,
          orgId: row.org_id,
          name: row.name,
          address: row.address,
          phoneNumber: row.phone_number,
          timezone: row.timezone,
          emergencyContactPhone: row.emergency_contact_phone,
          fireSafetyNoticeEnabled: row.fire_safety_notice_enabled === 1,
          fireSafetyNoticeText: row.fire_safety_notice_text,
          notes: row.notes,
          createdAt: new Date(row.created_at).toISOString(),
          updatedAt: new Date(row.updated_at).toISOString(),
        }
      );
    };
    const count = (table: string, propertyId: string) =>
      cell.query<{ n: number }>(
        `select count(*) as n from ${table} where property_id = ?`,
        propertyId,
      )[0]?.n;

    const oak = await cell.api<Property>("POST", "/properties", {
      name: "Oak Terrace",
      address: "200 Example Avenue, Springfield",
      timezone: "America/Chicago",
      emergencyContactPhone: "+15550107001",
      notes: "Gate code at the office",
    });
    assert.deepEqual(stored(oak.id), oak);
    assert.equal(oak.fireSafetyNoticeEnabled, true);
    assert.equal(oak.fireSafetyNoticeText, null);
    assert.equal(oak.orgId, world.orgId);
    assert.equal(oak.phoneNumber, null);

    const pine = await cell.mcp<Property>("property_create", {
      name: "Pine Commons",
      address: "300 Example Road, Springfield",
    });
    assert.deepEqual(stored(pine.id), pine);
    assert.equal(pine.orgId, world.orgId);
    assert.equal(pine.phoneNumber, null);
    assert.equal(pine.timezone, "America/New_York");

    const ownIds = rows()
      .filter((r) => r.org_id === world.orgId)
      .map((r) => r.id);
    assert.deepEqual(new Set(ownIds), new Set([pine.id, oak.id, world.propertyId]));
    const first = await cell.api<Page>("GET", "/properties?limit=2");
    assert.deepEqual(
      first.items.map((p) => p.id),
      ownIds.slice(0, 2),
    );
    assert.ok(first.nextCursor);
    const rest = await cell.mcp<Page>("property_list", { limit: 2, cursor: first.nextCursor });
    assert.deepEqual(
      rest.items.map((p) => p.id),
      ownIds.slice(2),
    );
    assert.equal(rest.nextCursor, null);
    const all = await cell.mcp<Page>("property_list", {});
    assert.deepEqual(all.items, [...first.items, ...rest.items]);
    for (const item of all.items) assert.deepEqual(item, stored(item.id));

    assert.deepEqual(await cell.mcp<Property>("property_get", { id: oak.id }), oak);
    assert.deepEqual(await cell.api<Property>("GET", `/properties/${pine.id}`), pine);

    const oakUpdated = await cell.api<Property>("PATCH", `/properties/${oak.id}`, {
      notes: null,
      emergencyContactPhone: null,
    });
    assert.deepEqual(stored(oak.id), oakUpdated);
    assert.ok(oakUpdated.updatedAt >= oak.updatedAt);
    assert.deepEqual(
      { ...oakUpdated, updatedAt: oak.updatedAt },
      { ...oak, notes: null, emergencyContactPhone: null },
    );
    const pineUpdated = await cell.mcp<Property>("property_update", {
      id: pine.id,
      name: "Pine Commons East",
    });
    assert.deepEqual(stored(pine.id), pineUpdated);
    assert.equal(pineUpdated.name, "Pine Commons East");
    assert.equal(pineUpdated.address, pine.address);
    const empty = await as(cell.apiKey, "PATCH", `/properties/${pine.id}`, {});
    assert.equal(empty.status, 422);
    assert.deepEqual(stored(pine.id), pineUpdated);
    const wording = "If there is any smoke, get out now and call 911.";
    const pineNotice = await cell.api<Property>("PATCH", `/properties/${pine.id}`, {
      fireSafetyNoticeText: wording,
    });
    assert.deepEqual(stored(pine.id), pineNotice);
    assert.equal(pineNotice.fireSafetyNoticeText, wording);
    const pineOff = await cell.mcp<Property>("property_update", {
      id: pine.id,
      fireSafetyNoticeEnabled: false,
    });
    assert.deepEqual(await cell.api<Property>("GET", `/properties/${pine.id}`), pineOff);
    assert.deepEqual(
      { enabled: pineOff.fireSafetyNoticeEnabled, text: pineOff.fireSafetyNoticeText },
      { enabled: false, text: wording },
    );
    const refused = {
      empty: (
        await as(cell.apiKey, "PATCH", `/properties/${pine.id}`, { fireSafetyNoticeText: "" })
      ).status,
      long: (
        await as(cell.apiKey, "PATCH", `/properties/${pine.id}`, {
          fireSafetyNoticeText: `${"a".repeat(200)}.`,
        })
      ).status,
    };
    assert.deepEqual(refused, { empty: 422, long: 422 });
    assert.deepEqual(stored(pine.id), pineOff);
    observe("fireSafetyNotice", {
      default: { enabled: oak.fireSafetyNoticeEnabled, text: oak.fireSafetyNoticeText },
      custom: pineNotice.fireSafetyNoticeText,
      off: pineOff.fireSafetyNoticeEnabled,
      refused,
    });

    const foreign = {
      get: await as(other.apiKey, "GET", `/properties/${oak.id}`),
      update: await as(other.apiKey, "PATCH", `/properties/${oak.id}`, { name: "Taken" }),
      remove: await as(other.apiKey, "DELETE", `/properties/${oak.id}`),
      list: await as(other.apiKey, "GET", "/properties"),
    };
    assert.equal(foreign.get.status, 404);
    assert.equal(foreign.update.status, 404);
    assert.equal(foreign.remove.status, 404);
    assert.equal(foreign.list.status, 200);
    assert.deepEqual(foreign.list.body, { items: [], nextCursor: null });
    const notFound = { rpc: -32000, code: "not_found", status: 404, fields: null };
    const foreignMcp = {
      get: await cell.mcpRejection("property_get", { id: oak.id }, other.apiKey),
      update: await cell.mcpRejection(
        "property_update",
        { id: oak.id, name: "Taken" },
        other.apiKey,
      ),
      remove: await cell.mcpRejection("property_delete", { id: oak.id }, other.apiKey),
    };
    assert.deepEqual(foreignMcp, { get: notFound, update: notFound, remove: notFound });
    assert.deepEqual(await cell.mcp("property_list", {}, other.apiKey), {
      items: [],
      nextCursor: null,
    });
    assert.deepEqual(stored(oak.id), oakUpdated);

    await cell.api("POST", `/properties/${oak.id}/units`, { label: "4D" });
    await cell.api("POST", "/documents", {
      propertyId: oak.id,
      title: "Laundry",
      kind: "policy",
      content: "The laundry room is open from seven in the morning until ten at night.",
    });
    const preview = await as(cell.apiKey, "DELETE", `/properties/${oak.id}?dry_run=true`);
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.body, {
      dryRun: true,
      operation: "property.delete",
      plan: {
        property: { id: oak.id, name: "Oak Terrace" },
        cascade: { units: 1, documents: 1, calls: 0, workOrders: 0 },
      },
    });
    assert.deepEqual(stored(oak.id), oakUpdated);
    assert.equal(count("units", oak.id), 1);
    assert.equal(count("documents", oak.id), 1);

    const removed = await as(cell.apiKey, "DELETE", `/properties/${oak.id}`);
    assert.equal(removed.status, 204);
    assert.equal(stored(oak.id), undefined);
    assert.equal(count("units", oak.id), 0);
    assert.equal(count("documents", oak.id), 0);
    assert.equal((await as(cell.apiKey, "GET", `/properties/${oak.id}`)).status, 404);

    await cell.mcp("property_delete", { id: pine.id });
    assert.equal(stored(pine.id), undefined);
    const mcpGone = await cell.mcpRejection("property_get", { id: pine.id });
    assert.deepEqual(mcpGone, { rpc: -32000, code: "not_found", status: 404, fields: null });

    assert.deepEqual(
      rows().map((r) => r.id),
      [world.propertyId],
    );
    assert.ok(stored(world.propertyId));

    const view = ({ id, orgId, createdAt: _c, updatedAt: _u, ...rest }: Property) => ({
      property: id === oak.id ? "oak" : id === pine.id ? "pine" : "seeded",
      tenant: orgId === world.orgId ? "operator" : "other",
      ...rest,
    });
    observe("property", {
      created: [view(oak), view(pine)],
      listed: all.items.map(view).sort((a, b) => a.name.localeCompare(b.name)),
      updated: [view(oakUpdated), view(pineUpdated)],
      emptyUpdateStatus: empty.status,
      foreignStatus: {
        get: foreign.get.status,
        update: foreign.update.status,
        remove: foreign.remove.status,
      },
      preview: (preview.body as { plan: { cascade: unknown } }).plan.cascade,
      deleteStatus: removed.status,
      mcpGetAfterDelete: mcpGone,
      foreignMcp,
    });
  },
};
