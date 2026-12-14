import assert from "node:assert/strict";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

type Minted = { apiKeyId: string; apiKey: string; scopes: string[]; propertyIds: string[] | null };
type RpcLine = {
  id: number;
  result?: { structuredContent?: Minted };
  error?: { code: number; message: string; data?: { code?: string } };
};

const UNKNOWN_PROPERTY = "00000000-0000-4000-8000-0000000000aa";

export const apikeyPropertyScope: Scenario = {
  name: "apikey-property-scope",
  summary:
    "An operator mints property-scoped keys through the image CLI and the stdio MCP server; foreign, unknown and empty property lists are refused alike, and each minted key is held to its property on HTTP and MCP for refused, gate, related-gate and handler operations while a record of another property stays out of reach.",
  proves: [
    "cli.apikey.create",
    "keys.property-scoped.mint.stdio-mcp",
    "keys.property-scoped.enforce",
  ],
  line: { kind: "legacy" },
  async run({ cell, world, observe }) {
    const home = world.propertyId;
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
    const foreign = (
      (
        await as(other.apiKey, "POST", "/properties", {
          name: "Birch Lane",
          address: "9 Birch Lane, Springfield, IL 62701",
        })
      ).body as { id: string }
    ).id;
    const outside = await cell.api<{ id: string }>("POST", "/properties", {
      name: "Elm Yard",
      address: "3 Elm Yard, Springfield, IL 62701",
    });
    await cell.api("POST", "/work-orders", {
      propertyId: outside.id,
      title: "Elm Yard gate sticks",
    });
    await cell.api("POST", "/documents", {
      title: "Elm Yard parking",
      kind: "policy",
      content: "Elm Yard parking spaces are assigned by the office.",
      propertyId: outside.id,
    });
    await cell.api("POST", "/documents", {
      title: "Company parking permits",
      kind: "policy",
      content: "Parking permits for every community are issued by the company office.",
    });

    const viaCli = JSON.parse(
      await cell.cli([
        "apikey",
        "create",
        "--org",
        cell.orgId,
        "--name",
        "front-desk",
        "--scopes",
        "read,write",
        "--property-ids",
        `${home},${home}`,
      ]),
    ) as Minted;
    assert.deepEqual(viaCli.scopes, ["read", "write"]);
    assert.deepEqual(viaCli.propertyIds, [home]);

    const orgKeyCount = () =>
      cell.query<{ n: number }>(
        "select count(*) as n from api_keys where org_id = ?",
        cell.orgId,
      )[0]?.n;
    assert.equal(orgKeyCount(), 2);
    const cliRefusal = (list: string) =>
      cell.cliResult([
        "apikey",
        "create",
        "--org",
        cell.orgId,
        "--name",
        "probe",
        "--property-ids",
        list,
      ]);
    const cliForeign = await cliRefusal(`${home},${foreign}`);
    const cliUnknown = await cliRefusal(`${home},${UNKNOWN_PROPERTY}`);
    const cliEmpty = await cliRefusal("");
    assert.notEqual(cliForeign.code, 0);
    assert.notEqual(cliEmpty.code, 0);
    assert.equal(cliEmpty.code, cliForeign.code);
    assert.deepEqual(cliForeign, cliUnknown);
    assert.ok(!JSON.stringify(cliForeign).includes(foreign));
    assert.equal(orgKeyCount(), 2);

    const call = (id: number, args: Record<string, unknown>) =>
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "apikey_create", arguments: { name: "agent", ...args } },
      });
    const stdout = await cell.cli(
      ["mcp", "--org", cell.orgId],
      `${[
        call(1, { scopes: ["read", "write"], "property-ids": [home] }),
        call(2, { "property-ids": [home, foreign] }),
        call(3, { "property-ids": [home, UNKNOWN_PROPERTY] }),
        call(4, { "property-ids": [] }),
      ].join("\n")}\n`,
    );
    const replies = new Map(
      stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as RpcLine)
        .map((line) => [line.id, line] as const),
    );
    const viaStdio = replies.get(1)?.result?.structuredContent;
    assert.ok(viaStdio, "stdio MCP did not mint");
    assert.deepEqual(viaStdio.scopes, ["read", "write"]);
    assert.deepEqual(viaStdio.propertyIds, [home]);
    const stdioForeign = replies.get(2)?.error;
    const stdioUnknown = replies.get(3)?.error;
    assert.deepEqual(stdioForeign, stdioUnknown);
    assert.equal(stdioForeign?.code, -32602);
    assert.equal(stdioForeign?.data?.code, "validation_error");
    assert.ok(!JSON.stringify(stdioForeign).includes(foreign));
    assert.equal(replies.get(4)?.error?.data?.code, "validation_error");

    assert.equal(orgKeyCount(), 3);
    const scopedRows = cell.query<{ name: string; scopes: string; property_ids: string }>(
      "select name, scopes, property_ids from api_keys where org_id = ? and property_ids is not null order by name",
      cell.orgId,
    );
    assert.deepEqual(
      scopedRows.map((row) => ({
        name: row.name,
        scopes: row.scopes,
        property_ids: row.property_ids,
      })),
      [
        { name: "agent", scopes: '["read","write"]', property_ids: JSON.stringify([home]) },
        { name: "front-desk", scopes: '["read","write"]', property_ids: JSON.stringify([home]) },
      ],
    );
    assert.equal(
      cell.query<{ n: number }>("select count(*) as n from api_keys where name = 'probe'")[0]?.n,
      0,
    );

    const workOrderTitles = (propertyId: string) =>
      cell
        .query<{ title: string }>(
          "select title from work_orders where property_id = ? order by title",
          propertyId,
        )
        .map((row) => row.title);
    const before = { home: workOrderTitles(home), outside: workOrderTitles(outside.id) };
    const propertyCount = () =>
      cell.query<{ n: number }>(
        "select count(*) as n from properties where org_id = ?",
        cell.orgId,
      )[0]?.n;
    assert.equal(propertyCount(), 2);

    const httpKey = viaCli.apiKey;
    const http = {
      refused: (await as(httpKey, "POST", "/properties", { name: "Ash", address: "4 Ash" })).status,
      gateOwn: (await as(httpKey, "GET", `/properties/${home}`)).status,
      gateOutside: (await as(httpKey, "GET", `/properties/${outside.id}`)).status,
      relatedOwn: (
        await as(httpKey, "POST", "/work-orders", {
          propertyId: home,
          title: "Maple Court porch light",
        })
      ).status,
      relatedOutside: (
        await as(httpKey, "POST", "/work-orders", {
          propertyId: outside.id,
          title: "Elm Yard fence",
        })
      ).status,
      handlerProperties: (
        (await as(httpKey, "GET", "/properties")).body as { items: { id: string }[] }
      ).items.map((item) => item.id === home),
      handlerDocuments: (
        (await as(httpKey, "GET", "/documents")).body as { items: { title: string }[] }
      ).items
        .map((item) => item.title)
        .sort(),
      handlerSearch: (
        (await as(httpKey, "POST", "/documents/search", { query: "parking" })).body as {
          hits: { documentTitle: string }[];
        }
      ).hits
        .map((hit) => hit.documentTitle)
        .sort(),
      handlerWorkOrders: (
        (await as(httpKey, "GET", "/work-orders")).body as { items: { title: string }[] }
      ).items
        .map((item) => item.title)
        .sort(),
    };
    assert.deepEqual(http, {
      refused: 403,
      gateOwn: 200,
      gateOutside: 403,
      relatedOwn: 201,
      relatedOutside: 403,
      handlerProperties: [true],
      handlerDocuments: ["Company parking permits", "Parking", "Pet policy"],
      handlerSearch: ["Company parking permits", "Parking"],
      handlerWorkOrders: ["Maple Court porch light"],
    });

    const mcpKey = viaStdio.apiKey;
    const status = (rejection: { status: number | null; code: string | null }) => ({
      status: rejection.status,
      code: rejection.code,
    });
    const mcp = {
      refused: status(
        await cell.mcpRejection("property_create", { name: "Ash", address: "4 Ash" }, mcpKey),
      ),
      gateOwn: (await cell.mcp<{ id: string }>("property_get", { id: home }, mcpKey)).id === home,
      gateOutside: status(await cell.mcpRejection("property_get", { id: outside.id }, mcpKey)),
      relatedOwn:
        (
          await cell.mcp<{ title: string }>(
            "work_order_create",
            { propertyId: home, title: "Maple Court mailbox" },
            mcpKey,
          )
        ).title === "Maple Court mailbox",
      relatedOutside: status(
        await cell.mcpRejection(
          "work_order_create",
          { propertyId: outside.id, title: "Elm Yard mailbox" },
          mcpKey,
        ),
      ),
      handlerProperties: (
        await cell.mcp<{ items: { id: string }[] }>("property_list", {}, mcpKey)
      ).items.map((item) => item.id === home),
      handlerDocuments: (
        await cell.mcp<{ items: { title: string }[] }>("document_list", {}, mcpKey)
      ).items
        .map((item) => item.title)
        .sort(),
      handlerSearch: (
        await cell.mcp<{ hits: { documentTitle: string }[] }>(
          "document_search",
          { query: "parking" },
          mcpKey,
        )
      ).hits
        .map((hit) => hit.documentTitle)
        .sort(),
      handlerWorkOrders: (
        await cell.mcp<{ items: { title: string }[] }>("work_order_list", {}, mcpKey)
      ).items
        .map((item) => item.title)
        .sort(),
    };
    assert.deepEqual(mcp, {
      refused: { status: 403, code: "forbidden" },
      gateOwn: true,
      gateOutside: { status: 403, code: "forbidden" },
      relatedOwn: true,
      relatedOutside: { status: 403, code: "forbidden" },
      handlerProperties: [true],
      handlerDocuments: ["Company parking permits", "Parking", "Pet policy"],
      handlerSearch: ["Company parking permits", "Parking"],
      handlerWorkOrders: ["Maple Court mailbox", "Maple Court porch light"],
    });

    assert.equal(propertyCount(), 2);
    assert.deepEqual(workOrderTitles(outside.id), ["Elm Yard gate sticks"]);
    assert.deepEqual(
      workOrderTitles(home),
      [...before.home, "Maple Court mailbox", "Maple Court porch light"].sort(),
    );
    observe("apikey-property-scope", {
      http,
      mcp,
      cliRefused: [cliForeign.code !== 0, cliEmpty.code !== 0],
    });
  },
};
