import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { ACKNOWLEDGEMENT, REPORTS_PATH } from "../fakes/reports.js";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

const key = "verify-report-retry";
const fakeMarker = "Bearer synthetic-marker-not-a-credential";
const unavailable = "R-UNKNOWN22222";
const first = "R-TEST2222222A";
const second = "R-TEST2222222B";
const third = "R-TEST2222222C";
const payload = {
  summary: "Synthetic report",
  description: "A verification-only incident.",
  operation: "properties.list",
  requestIds: ["verify-request"],
  expected: "An empty array",
  actual: "A synthetic warning",
  severity: "question",
};
const changed = { ...payload, actual: "Different synthetic outcome" };
const httpRequestId = (index: number) => `verify-report-${index + 1}`;
const payloadHash = (value: typeof payload) =>
  createHash("sha256")
    .update(JSON.stringify(Object.entries(value).sort()))
    .digest("hex");

function check(actual: unknown, expected: unknown, label: string) {
  assert.ok(isDeepStrictEqual(actual, expected), label);
}

function parse<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error("report verification received invalid JSON");
  }
}

export const apiReports: Scenario = {
  name: "api-reports",
  summary:
    "Create, replay, and read synthetic engineering reports over HTTP and MCP through the signed control-plane bridge.",
  proves: ["api.reports.create", "mcp.reports.create", "api.reports.get", "mcp.reports.get"],
  line: { kind: "legacy" },
  controlPlane: true,
  evidenceSecrets: [fakeMarker],
  checkJournal(journal, cell) {
    const keyNames = new Map(
      cell
        .query<{ id: string; name: string }>(
          "select id, name from api_keys where org_id = ?",
          cell.orgId,
        )
        .map(({ id, name }) => [id, name]),
    );
    const audit = cell.query<{ surface: string; requestId: string | null }>(
      `select surface, request_id as requestId from audit_log
       where org_id = ? and operation_id in ('reports.create', 'reports.get') order by rowid`,
      cell.orgId,
    );
    const correlated = new Set<string>();
    const actual = journal.map(({ service, method, path, outcome, detail }, index) => {
      const entry = detail as
        | {
            kind?: string;
            idempotencyKey?: string | null;
            inputHash?: string | null;
            keyId?: string;
            orgId?: string;
            scopes?: string[];
            propertyIds?: string[] | null;
            requestIdHash?: string;
          }
        | undefined;
      const row = audit[index];
      const id = row?.requestId;
      assert.ok(
        id &&
          (row.surface === "http" ? id === httpRequestId(index) : row.surface === "mcp") &&
          !correlated.has(id) &&
          entry?.requestIdHash === createHash("sha256").update(id).digest("hex"),
        "signed report request ID did not match the operation audit",
      );
      correlated.add(id);
      return [
        service,
        method,
        path,
        outcome,
        entry?.kind,
        entry?.idempotencyKey,
        entry?.inputHash,
        keyNames.get(entry?.keyId ?? ""),
        entry?.orgId === cell.orgId,
        entry?.scopes,
        entry?.propertyIds,
        row.surface,
      ];
    });
    const entry = (
      surface: "http" | "mcp",
      method: string,
      suffix: string,
      kind: string,
      idempotencyKey: string | null = null,
      scoped = false,
    ) => [
      "control-plane",
      method,
      REPORTS_PATH + suffix,
      "served",
      kind,
      idempotencyKey,
      method === "GET" ? null : payloadHash(kind === "conflict" ? changed : payload),
      scoped ? "report-scoped-reader" : "bootstrap",
      true,
      scoped ? ["read"] : ["read", "write", "admin"],
      scoped ? [cell.propertyId] : null,
      surface,
    ];
    check(
      actual,
      [
        entry("http", "POST", "", "created", key),
        entry("mcp", "POST", "", "replay", key),
        entry("http", "POST", "", "conflict", key),
        entry("mcp", "POST", "", "conflict", key),
        entry("http", "GET", `/${first}`, "read"),
        entry("mcp", "GET", `/${first}`, "read"),
        entry("mcp", "POST", "", "created", key, true),
        entry("http", "POST", "", "replay", key, true),
        entry("mcp", "POST", "", "created"),
        entry("http", "GET", `/${third}`, "read"),
        entry("http", "GET", `/${unavailable}`, "missing"),
        entry("mcp", "GET", `/${unavailable}`, "missing"),
      ],
      "report bridge journal changed",
    );
  },
  async run({ cell, world, observe }) {
    const versionResponse = await fetch(`${cell.url}/version`, {
      signal: AbortSignal.timeout(5_000),
    });
    assert.ok(versionResponse.ok, "could not read the tested image version");
    const { version, commit: revision } = parse<{ version?: string; commit?: string }>(
      await versionResponse.text(),
    );
    const configured = await fetch(`${cell.harness.fakesUrl}/__verify/reports`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-verify-token": cell.harness.controlToken,
      },
      body: JSON.stringify({ version, revision, clockOffsetMs: cell.now() - Date.now() }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.ok(configured.ok, "report fake refused the tested image metadata");
    await configured.body?.cancel();
    const minted = await cell.cliResult([
      "apikey",
      "create",
      "--org",
      world.orgId,
      "--name",
      "report-scoped-reader",
      "--scopes",
      "read",
      "--property-ids",
      world.propertyId,
    ]);
    assert.ok(minted.code === 0, "could not create the scoped report key");
    const { apiKey: scoped } = parse<{ apiKey: string }>(minted.stdout);
    assert.ok(/^tg_live_[\w-]{32}$/.test(scoped), "scoped report key format changed");
    let requestIndex = 0;
    const send = async (
      method: string,
      path: string,
      token: string,
      body?: unknown,
      replay?: string,
    ) => {
      const requestId = httpRequestId(requestIndex++);
      const raw = body === undefined ? undefined : JSON.stringify(body);
      const response = await new Promise<{ status: number; text: string }>((resolve, reject) => {
        const req = request(
          `${cell.url}${path}`,
          {
            method,
            signal: AbortSignal.timeout(10_000),
            headers: {
              host: PUBLIC_HOST,
              authorization: `Bearer ${token}`,
              ...(path !== "/mcp" ? { "x-request-id": requestId } : {}),
              ...(raw === undefined
                ? {}
                : { "content-type": "application/json", "content-length": Buffer.byteLength(raw) }),
              ...(path === "/mcp" ? { accept: "application/json, text/event-stream" } : {}),
              ...(replay ? { "idempotency-key": replay } : {}),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > 32_768) res.destroy(new Error("report response too large"));
              else chunks.push(chunk);
            });
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                text: Buffer.concat(chunks).toString("utf8"),
              }),
            );
            res.on("error", () => reject(new Error("report response failed")));
          },
        );
        req.on("error", () => reject(new Error("report request failed")));
        req.end(raw);
      });
      assert.ok(
        ![cell.apiKey, scoped, fakeMarker].some((value) => response.text.includes(value)),
        "report response reflected a credential marker",
      );
      return { status: response.status, body: parse<unknown>(response.text) };
    };
    const rpc = (name: string, args: Record<string, unknown>, token = cell.apiKey) =>
      send("POST", "/mcp", token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });
    type Response = Awaited<ReturnType<typeof send>>;
    const result = ({ status, body }: Response) => {
      const { result, error } = body as {
        result?: { structuredContent?: unknown; isError?: boolean };
        error?: unknown;
      };
      assert.ok(
        status === 200 && result && !result.isError && !error,
        "MCP report operation failed",
      );
      return result.structuredContent;
    };
    const httpError = ({ status, body }: Response) => {
      const { error } = body as { error?: { code: string; message: string } };
      return [status, error?.code, error?.message];
    };
    const mcpError = ({ status, body }: Response) => {
      const { error, result } = body as {
        error?: { code?: number; message?: string; data?: { code?: string; status?: number } };
        result?: unknown;
      };
      return [status, error?.code, error?.message, error?.data?.code, error?.data?.status, result];
    };
    const accepted = (number: string) => ({ number, status: "received", message: ACKNOWLEDGEMENT });
    const get = (number: string) => ({
      number,
      status: "investigating",
      publicReply: "Reviewing the synthetic incident.",
    });
    const create = (token: string, body: unknown, replay?: string) =>
      send("POST", "/v1/reports", token, body, replay);
    const fetchReport = (number: string) => send("GET", `/v1/reports/${number}`, cell.apiKey);
    const conflict = "Idempotency key was used for a different report";
    check(
      await create(cell.apiKey, payload, key),
      { status: 200, body: accepted(first) },
      "HTTP report create changed",
    );
    check(
      result(await rpc("reports_create", { ...payload, idempotencyKey: key })),
      accepted(first),
      "MCP retry created a second report",
    );
    check(
      httpError(await create(cell.apiKey, changed, key)),
      [409, "conflict", conflict],
      "HTTP changed retry was accepted",
    );
    check(
      mcpError(await rpc("reports_create", { ...changed, idempotencyKey: key })),
      [200, -32000, `MCP error -32000: ${conflict}`, "conflict", 409, undefined],
      "MCP changed retry was accepted",
    );
    check(
      await fetchReport(first),
      { status: 200, body: get(first) },
      "HTTP report status changed",
    );
    check(
      result(await rpc("reports_get", { number: first })),
      get(first),
      "MCP report status differed",
    );
    check(
      result(await rpc("reports_create", { ...payload, idempotencyKey: key }, scoped)),
      accepted(second),
      "scoped caller replayed the bootstrap caller's report",
    );
    check(
      await create(scoped, payload, key),
      { status: 200, body: accepted(second) },
      "scoped retry did not replay",
    );
    check(
      result(await rpc("reports_create", payload)),
      accepted(third),
      "unkeyed report creation failed",
    );
    check(
      await fetchReport(third),
      { status: 200, body: get(third) },
      "unkeyed report could not be read",
    );
    check(
      httpError(await fetchReport(unavailable)),
      [404, "not_found", "Report not found"],
      "HTTP missing report changed",
    );
    check(
      mcpError(await rpc("reports_get", { number: unavailable })),
      [200, -32000, "MCP error -32000: Report not found", "not_found", 404, undefined],
      "MCP missing report changed",
    );
    const unsafe = { ...payload, description: fakeMarker };
    const remove = "Remove API keys and bearer tokens from the report";
    check(
      httpError(await create(cell.apiKey, unsafe)),
      [422, "validation_error", remove],
      "HTTP marker was not refused",
    );
    check(
      mcpError(await rpc("reports_create", unsafe)),
      [
        200,
        -32602,
        "MCP error -32602: Remove API keys and bearer tokens from the report",
        "validation_error",
        undefined,
        undefined,
      ],
      "MCP marker was not refused",
    );
    observe("reports", {
      created: [first, second, third],
      status: get(first).status,
      scopedReplay: true,
      markerRejected: true,
    });
  },
};
