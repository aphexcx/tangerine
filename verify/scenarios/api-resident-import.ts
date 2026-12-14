import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

type Result = {
  rowKey: string;
  status: "created" | "matched" | "failed";
  residentId: string | null;
  error: string | null;
  allowedEvents: string[];
  refusalReason: { code: string; message: string } | null;
};

type ImportRow = {
  org_id: string;
  import_id: string;
  property_id: string | null;
  row_key: string;
  request_hash: string;
  status: string;
  resident_id: string | null;
  error: string | null;
};

type Row = {
  rowKey: string;
  propertyId: string;
  unitId: string;
  name: string;
  phone: string;
  email?: string | null;
};

const IMPORT_ID = "7a1c0f2e-5b6d-4e8f-9a0b-1c2d3e4f5a6b";
const hash = (row: Row) =>
  createHash("sha256")
    .update(JSON.stringify([row.propertyId, row.unitId, row.name, row.phone, row.email ?? null]))
    .digest("hex");
const byKey = (items: Result[]) => [...items].sort((a, b) => a.rowKey.localeCompare(b.rowKey));

export const apiResidentImport: Scenario = {
  name: "api-resident-import",
  summary:
    "An operator imports parsed resident rows and reads the import back through HTTP and MCP; new rows create residents, exact rows match them, conflicting or foreign rows fail and can be retried, a changed row key is refused, a read-only key sees results it cannot act on, deleting an imported resident redacts the import, and another tenant's import with the same id stays separate on both transports.",
  proves: [
    "api.resident-import.rows",
    "mcp.resident-import.rows",
    "api.resident-import.get",
    "mcp.resident-import.get",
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
    const httpError = (reply: { status: number; body: unknown }) => {
      const error = (
        reply.body as {
          error?: {
            code: string;
            message: string;
            details?: { code: string; path: (string | number)[]; keys?: string[] }[];
          };
        } | null
      )?.error;
      return {
        status: reply.status,
        code: error?.code ?? null,
        message: error?.message ?? null,
        issues:
          error?.details?.map((d) => ({
            code: d.code,
            path: d.path.join("."),
            ...(d.keys ? { keys: d.keys } : {}),
          })) ?? null,
      };
    };
    const home = world.propertyId;
    const importRows = (orgId: string) =>
      cell
        .query<ImportRow>(
          "select * from resident_import_rows where org_id = ? order by row_key",
          orgId,
        )
        .map((row) => ({
          importId: row.import_id,
          propertyId: row.property_id,
          rowKey: row.row_key,
          requestHash: row.request_hash,
          status: row.status,
          residentId: row.resident_id,
          error: row.error,
        }));
    const residents = (orgId = world.orgId) =>
      cell
        .query<{
          id: string;
          org_id: string;
          unit_id: string | null;
          name: string;
          phone: string | null;
          email: string | null;
        }>(
          "select id, org_id, unit_id, name, phone, email from residents where org_id = ? order by id",
          orgId,
        )
        .map((row) => ({
          id: row.id,
          orgId: row.org_id,
          unitId: row.unit_id,
          name: row.name,
          phone: row.phone,
          email: row.email,
        }));
    const resident = (id: string | null) => residents().find((r) => r.id === id);
    const rowsPath = `/resident-imports/${IMPORT_ID}/rows`;
    const getPath = `/resident-imports/${IMPORT_ID}`;
    const replay = (
      rowKey: string,
      status: Result["status"],
      residentId: string | null,
      error: string | null = null,
    ): Result => ({
      rowKey,
      status,
      residentId,
      error,
      allowedEvents: [status === "failed" ? "retry" : "replay"],
      refusalReason: null,
    });

    const birch = await as(other.apiKey, "POST", "/properties", {
      name: "Birch Lane",
      address: "9 Birch Lane, Springfield, IL 62701",
    });
    const foreignProperty = (birch.body as { id: string }).id;
    const foreignUnit = (
      (await as(other.apiKey, "POST", `/properties/${foreignProperty}/units`, { label: "9A" }))
        .body as { id: string }
    ).id;

    const birchAri = (
      (
        await as(other.apiKey, "POST", "/residents", {
          name: "Ari Birch",
          phone: "+15550100602",
          unitId: foreignUnit,
        })
      ).body as { id: string }
    ).id;
    const jo: Row = {
      rowKey: "row-1",
      propertyId: home,
      unitId: world.units["1A"] as string,
      name: "Jo Lin",
      phone: "+15550100601",
      email: "jo@example.com",
    };
    const dana: Row = {
      rowKey: "row-2",
      propertyId: home,
      unitId: world.units["2B"] as string,
      name: "Dana Reyes",
      phone: "+15550100201",
    };
    const samuel: Row = {
      rowKey: "row-3",
      propertyId: home,
      unitId: world.units["3C"] as string,
      name: "Samuel Okafor",
      phone: "+15550100301",
    };
    const stray: Row = {
      rowKey: "row-4",
      propertyId: foreignProperty,
      unitId: foreignUnit,
      name: "Pat Birch",
      phone: "+15550100701",
    };
    const before = residents();
    const first = await cell.api<{ items: Result[] }>("POST", rowsPath, {
      rows: [jo, dana, samuel, stray],
    });
    const joId = first.items[0]?.residentId ?? null;
    assert.deepEqual(first.items, [
      replay("row-1", "created", joId),
      replay("row-2", "matched", world.residents.dana),
      replay("row-3", "failed", null, "phone matches a resident with conflicting details"),
      replay("row-4", "failed", null, "property or unit not found in organization"),
    ]);
    assert.deepEqual(resident(joId), {
      id: joId,
      orgId: world.orgId,
      unitId: jo.unitId,
      name: "Jo Lin",
      phone: "+15550100601",
      email: "jo@example.com",
    });
    assert.deepEqual(
      residents().filter((r) => r.id !== joId),
      before,
    );
    const expectedRows = (results: Result[], sources: Row[]) =>
      results.map((result, i) => ({
        importId: IMPORT_ID,
        propertyId: sources[i]?.propertyId,
        rowKey: result.rowKey,
        requestHash: hash(sources[i] as Row),
        status: result.status,
        residentId: result.residentId,
        error: result.error,
      }));
    assert.deepEqual(importRows(world.orgId), expectedRows(first.items, [jo, dana, samuel, stray]));

    const beforeReplay = { rows: importRows(world.orgId), residents: residents() };
    const stillFailing = await cell.mcp<{ items: Result[] }>("resident_import_rows", {
      importId: IMPORT_ID,
      rows: [jo, samuel],
    });
    assert.deepEqual(stillFailing.items, [first.items[0], first.items[2]]);
    assert.deepEqual({ rows: importRows(world.orgId), residents: residents() }, beforeReplay);
    await cell.api("PATCH", `/residents/${world.residents.sam}`, { name: "Samuel Okafor" });
    const ari: Row = {
      rowKey: "row-5",
      propertyId: home,
      unitId: world.units["1A"] as string,
      name: "Ari Cole",
      phone: "+15550100602",
      email: null,
    };
    const second = await cell.mcp<{ items: Result[] }>("resident_import_rows", {
      importId: IMPORT_ID,
      rows: [samuel, ari],
    });
    const ariId = second.items[1]?.residentId ?? null;
    assert.deepEqual(second.items, [
      replay("row-3", "matched", world.residents.sam),
      replay("row-5", "created", ariId),
    ]);
    assert.deepEqual(resident(ariId), {
      id: ariId,
      orgId: world.orgId,
      unitId: ari.unitId,
      name: "Ari Cole",
      phone: "+15550100602",
      email: null,
    });
    const afterImports = byKey([
      first.items[0],
      first.items[1],
      second.items[0],
      first.items[3],
      second.items[1],
    ] as Result[]);
    assert.deepEqual(
      importRows(world.orgId),
      expectedRows(afterImports, [jo, dana, samuel, stray, ari]),
    );

    const settledRows = importRows(world.orgId);
    const settledResidents = residents();
    const changed = { ...jo, name: "Joanna Lin" };
    const changedHttp = httpError(await as(cell.apiKey, "POST", rowsPath, { rows: [changed] }));
    assert.deepEqual(changedHttp, {
      status: 409,
      code: "conflict",
      message: "row key was already used for different data",
      issues: null,
    });
    const changedMcp = await cell.mcpRejection(
      "resident_import_rows",
      { importId: IMPORT_ID, rows: [changed] },
      cell.apiKey,
      { message: true },
    );
    assert.deepEqual(changedMcp, {
      rpc: -32000,
      code: "conflict",
      status: 409,
      fields: null,
      message: "MCP error -32000: row key was already used for different data",
    });
    const fresh: Row = { ...ari, rowKey: "row-6", phone: "+15550100603", name: "Bo Cole" };
    const duplicateReply = await as(cell.apiKey, "POST", rowsPath, {
      rows: [fresh, { ...fresh, name: "Bo Cole Jr" }],
    });
    assert.equal(
      (duplicateReply.body as { error: { details: { message: string }[] } }).error.details[0]
        ?.message,
      "row keys must be unique within a request",
    );
    const duplicateHttp = httpError(duplicateReply);
    assert.deepEqual(duplicateHttp, {
      status: 422,
      code: "validation_error",
      message: "invalid request body",
      issues: [{ code: "custom", path: "" }],
    });
    const duplicateMcp = await cell.mcpRejection("resident_import_rows", {
      importId: IMPORT_ID,
      rows: [fresh, { ...fresh, name: "Bo Cole Jr" }],
    });
    assert.deepEqual(duplicateMcp, {
      rpc: -32602,
      code: "validation_error",
      status: null,
      fields: [""],
    });
    const unknownHttp = httpError(
      await as(cell.apiKey, "POST", rowsPath, { rows: [{ ...fresh, unitLabel: "1A" }] }),
    );
    assert.deepEqual(unknownHttp, {
      status: 422,
      code: "validation_error",
      message: "invalid request body",
      issues: [{ code: "unrecognized_keys", path: "rows.0", keys: ["unitLabel"] }],
    });
    const unknownMcp = await cell.mcpRejection("resident_import_rows", {
      importId: IMPORT_ID,
      rows: [{ ...fresh, unitLabel: "1A" }],
    });
    assert.deepEqual(unknownMcp, {
      rpc: -32602,
      code: "validation_error",
      status: null,
      fields: ["rows.0"],
      keys: ["unitLabel"],
    });
    assert.deepEqual(importRows(world.orgId), settledRows);
    assert.deepEqual(residents(), settledResidents);

    const readHttp = await cell.api<{ items: Result[]; redacted: boolean }>("GET", getPath);
    const readMcp = await cell.mcp<{ items: Result[]; redacted: boolean }>("resident_import_get", {
      importId: IMPORT_ID,
    });
    assert.deepEqual(
      { items: byKey(readHttp.items), redacted: readHttp.redacted },
      { items: afterImports, redacted: false },
    );
    assert.deepEqual(
      { items: byKey(readMcp.items), redacted: readMcp.redacted },
      {
        items: afterImports,
        redacted: false,
      },
    );

    const reader = JSON.parse(
      await cell.cli([
        "apikey",
        "create",
        "--org",
        world.orgId,
        "--name",
        "Import auditor",
        "--scopes",
        "read",
      ]),
    ) as { apiKey: string };
    const readOnly = await as(reader.apiKey, "GET", getPath);
    const writeUnavailable = {
      code: "write_unavailable",
      message: "An organization-wide key with write scope is required.",
    };
    assert.deepEqual(
      byKey((readOnly.body as { items: Result[] }).items),
      afterImports.map((item) => ({ ...item, allowedEvents: [], refusalReason: writeUnavailable })),
    );
    const readOnlyMcp = await cell.mcp<{ items: Result[]; redacted: boolean }>(
      "resident_import_get",
      { importId: IMPORT_ID },
      reader.apiKey,
    );
    assert.deepEqual(readOnlyMcp, readOnly.body);
    const readOnlyWrite = httpError(await as(reader.apiKey, "POST", rowsPath, { rows: [fresh] }));
    const readOnlyWriteMcp = await cell.mcpRejection(
      "resident_import_rows",
      { importId: IMPORT_ID, rows: [fresh] },
      reader.apiKey,
      { message: true },
    );
    assert.deepEqual(readOnlyWrite, {
      status: 403,
      code: "scope_denied",
      message: "resident-import.rows requires the write scope; this key has read",
      issues: null,
    });
    assert.deepEqual(readOnlyWriteMcp, {
      rpc: -32000,
      code: "scope_denied",
      status: 403,
      fields: null,
      message: "MCP error -32000: resident-import.rows requires the write scope; this key has read",
    });
    assert.deepEqual(importRows(world.orgId), settledRows);

    const foreignGet = {
      http: (await as(other.apiKey, "GET", getPath)).body,
      mcp: await cell.mcp("resident_import_get", { importId: IMPORT_ID }, other.apiKey),
    };
    assert.deepEqual(foreignGet, {
      http: { items: [], redacted: false },
      mcp: { items: [], redacted: false },
    });
    const intruder: Row = {
      ...fresh,
      rowKey: "row-1",
      name: "Jo Lin",
      phone: "+15550100601",
      unitId: jo.unitId,
    };
    const foreignHttp = (await as(other.apiKey, "POST", rowsPath, { rows: [intruder] })).body as {
      items: Result[];
    };
    const foreignMcp = await cell.mcp<{ items: Result[] }>(
      "resident_import_rows",
      { importId: IMPORT_ID, rows: [{ ...intruder, rowKey: "row-2" }] },
      other.apiKey,
    );
    const notInOrg = "property or unit not found in organization";
    assert.deepEqual(foreignHttp.items, [replay("row-1", "failed", null, notInOrg)]);
    assert.deepEqual(foreignMcp.items, [replay("row-2", "failed", null, notInOrg)]);
    const danaPhone: Row = {
      rowKey: "row-3",
      propertyId: foreignProperty,
      unitId: foreignUnit,
      name: "Dana Birch",
      phone: "+15550100201",
    };
    const birchHttp = (await as(other.apiKey, "POST", rowsPath, { rows: [danaPhone] })).body as {
      items: Result[];
    };
    const birchMcp = await cell.mcp<{ items: Result[] }>(
      "resident_import_rows",
      {
        importId: IMPORT_ID,
        rows: [{ ...danaPhone, rowKey: "row-4", name: "Sam Birch", phone: "+15550100301" }],
      },
      other.apiKey,
    );
    const birchResidents = residents(other.orgId);
    const birchId = (name: string) => birchResidents.find((r) => r.name === name)?.id ?? null;
    assert.deepEqual(birchHttp.items, [replay("row-3", "created", birchId("Dana Birch"))]);
    assert.deepEqual(birchMcp.items, [replay("row-4", "created", birchId("Sam Birch"))]);
    assert.deepEqual(birchResidents.map((r) => [r.name, r.phone, r.unitId]).sort(), [
      ["Ari Birch", "+15550100602", foreignUnit],
      ["Dana Birch", "+15550100201", foreignUnit],
      ["Sam Birch", "+15550100301", foreignUnit],
    ]);
    assert.ok(birchResidents.some((r) => r.id === birchAri));
    assert.deepEqual(importRows(world.orgId), settledRows);
    assert.deepEqual(residents(), settledResidents);
    assert.deepEqual(
      importRows(other.orgId).map((row) => [row.importId, row.rowKey, row.status]),
      [
        [IMPORT_ID, "row-1", "failed"],
        [IMPORT_ID, "row-2", "failed"],
        [IMPORT_ID, "row-3", "created"],
        [IMPORT_ID, "row-4", "created"],
      ],
    );

    await cell.api("DELETE", `/residents/${joId}`);
    const redactedRows = importRows(world.orgId);
    assert.deepEqual(
      redactedRows
        .filter((row) => row.requestHash === "redacted")
        .map((row) => [
          row.status,
          row.residentId,
          row.error,
          /^redacted:[0-9a-f]{32}$/.test(row.rowKey),
        ])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      [
        ["created", null, null, true],
        ["failed", null, null, true],
      ],
    );
    assert.deepEqual(
      redactedRows.filter((row) => row.requestHash !== "redacted"),
      settledRows.filter((row) => ["row-2", "row-3", "row-5"].includes(row.rowKey)),
    );
    const redactedRead = await cell.mcp<{ items: Result[]; redacted: boolean }>(
      "resident_import_get",
      { importId: IMPORT_ID },
    );
    const importRedacted = {
      code: "import_redacted",
      message: "This import was redacted. Start a new import.",
    };
    assert.equal(redactedRead.redacted, true);
    assert.deepEqual(
      redactedRead.items.map((item) => item.refusalReason),
      redactedRead.items.map(() => importRedacted),
    );
    assert.deepEqual(
      redactedRead.items.map((item) => item.allowedEvents),
      redactedRead.items.map(() => []),
    );
    assert.deepEqual(await cell.api("GET", getPath), redactedRead);
    const afterRedaction = httpError(await as(cell.apiKey, "POST", rowsPath, { rows: [fresh] }));
    assert.deepEqual(afterRedaction, {
      status: 409,
      code: "import_redacted",
      message: "This import was redacted. Start a new import.",
      issues: null,
    });
    const afterRedactionMcp = await cell.mcpRejection(
      "resident_import_rows",
      { importId: IMPORT_ID, rows: [fresh] },
      cell.apiKey,
      { message: true },
    );
    assert.deepEqual(afterRedactionMcp, {
      rpc: -32000,
      code: "import_redacted",
      status: 409,
      fields: null,
      message: "MCP error -32000: This import was redacted. Start a new import.",
    });
    assert.deepEqual(importRows(world.orgId), redactedRows);
    assert.deepEqual(
      importRows(other.orgId).map((row) => row.requestHash === "redacted"),
      [false, false, false, false],
    );

    const names = new Map<string | null, string>([
      [joId, "jo"],
      [ariId, "ari"],
      [world.residents.dana, "dana"],
      [world.residents.sam, "sam"],
      [birchId("Dana Birch"), "birch-dana"],
      [birchId("Sam Birch"), "birch-sam"],
      [null, "none"],
    ]);
    const view = (items: Result[]) =>
      byKey(items).map((item) => ({
        ...item,
        rowKey: item.rowKey.startsWith("redacted:") ? "redacted" : item.rowKey,
        residentId: names.get(item.residentId),
      }));
    observe("resident-import", {
      first: view(first.items),
      stillFailing: view(stillFailing.items),
      second: view(second.items),
      read: view(readHttp.items),
      readOnly: view((readOnly.body as { items: Result[] }).items),
      redacted: view(redactedRead.items).sort((a, b) =>
        `${a.status}${a.error}`.localeCompare(`${b.status}${b.error}`),
      ),
      rejections: {
        changedHttp,
        changedMcp,
        duplicateHttp,
        duplicateMcp,
        unknownHttp,
        unknownMcp,
        readOnlyWrite,
        readOnlyWriteMcp,
        afterRedaction,
        afterRedactionMcp,
      },
      foreign: {
        get: foreignGet,
        http: view(foreignHttp.items),
        mcp: view(foreignMcp.items),
        ownHttp: view(birchHttp.items),
        ownMcp: view(birchMcp.items),
      },
    });
  },
};
