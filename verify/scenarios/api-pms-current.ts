import assert from "node:assert/strict";
import { createDecipheriv } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { RENTVINE_ACCOUNT, RENTVINE_CREDENTIAL } from "../fakes/rentvine.js";
import { check, credentialMarkers, parse, pmsClient, type Reply, SEALING_KEY } from "../lib/pms.js";
import type { Scenario } from "../lib/scenario.js";

const CONNECTIONS = "/pms/connections";
const CURRENT = "/pms/current";
const WRONG_SECRET = "verify-invalid-rentvine-secret";
const evidenceSecrets = credentialMarkers(RENTVINE_CREDENTIAL, {
  ...RENTVINE_CREDENTIAL,
  secret: WRONG_SECRET,
});

type Current = {
  connection: {
    id: string;
    kind: string;
    status: string;
    lastSyncedAt: string | null;
    error: string | null;
  } | null;
};

export const apiPmsCurrent: Scenario = {
  name: "api-pms-current",
  summary:
    "Connect the Core image to an isolated fake Rentvine account. Verify credential rejection, sealed storage, and tenant-isolated connection health over HTTP and MCP.",
  proves: ["api.pms.connect", "api.pms.current", "mcp.pms.current"],
  line: { kind: "legacy" },
  rentvine: "current",
  env: { PMS_CREDENTIAL_KEYS: `verify:${SEALING_KEY}` },
  evidenceSecrets,
  checkJournal(journal) {
    const calls = journal
      .map(({ service, method, path, key, outcome }) =>
        JSON.stringify([service, method, path, key, outcome]),
      )
      .sort();
    const statusPath = "/maintenance/work-order/statuses";
    const expectedCalls = [
      [statusPath, "401"],
      [statusPath, "200"],
      [statusPath, "200"],
      [statusPath, "200"],
      ["/properties/export", "200"],
      ["/properties/units/export", "200"],
      ["/tenants", "200"],
      ["/leases/export", "200"],
      ["/maintenance/work-orders", "200"],
    ]
      .map(([path, status]) =>
        JSON.stringify(["rentvine", "GET", `/api/manager${path}`, status, "served"]),
      )
      .sort();
    check(calls, expectedCalls, "unexpected Rentvine fake call journal");
  },
  async run({ cell, world, observe }) {
    const tenant = await cell.cliResult(["org", "create", "--name", "Birch Lane Rentals"]);
    assert.ok(tenant.code === 0, "could not create the foreign organization");
    const foreign = parse<{ apiKey: string }>(tenant.stdout);
    const mint = await cell.cliResult([
      "apikey",
      "create",
      "--org",
      world.orgId,
      "--name",
      "PMS scope test",
      "--scopes",
      "read",
      "--property-ids",
      world.propertyId,
    ]);
    assert.ok(mint.code === 0, "could not mint the scoped fixture key");
    const { apiKey: scoped } = parse<{ apiKey: string }>(mint.stdout);
    assert.ok(
      [cell.apiKey, foreign.apiKey, scoped].every(
        (key) => typeof key === "string" && /^tg_live_[\w-]{32}$/.test(key),
      ),
      "PMS test key receipt was invalid",
    );
    const credentials = [...evidenceSecrets, cell.apiKey, foreign.apiKey, scoped];
    const send = pmsClient(cell, credentials);
    const httpCurrent = (key = cell.apiKey, deadline?: AbortSignal) =>
      send("GET", `/v1${CURRENT}`, key, undefined, deadline);
    const mcpCurrent = (key = cell.apiKey) =>
      send("POST", "/mcp", key, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "pms_current", arguments: {} },
      });
    const result = (reply: Reply) => {
      const { result, error } = reply.body as {
        result?: { isError?: boolean; structuredContent?: unknown; content?: { text?: string }[] };
        error?: unknown;
      };
      assert.ok(reply.status === 200 && result && !result.isError && !error, "MCP current failed");
      return (result.structuredContent ?? parse(result.content?.[0]?.text ?? "")) as Current;
    };
    const connect = (credential = RENTVINE_CREDENTIAL) =>
      send("POST", `/v1${CONNECTIONS}`, cell.apiKey, {
        kind: "rentvine",
        accountRef: RENTVINE_ACCOUNT,
        credentials: credential,
      });
    const errorOf = (reply: Reply) => {
      const { error } = reply.body as { error?: { code?: string; message?: string } };
      return [reply.status, error?.code, error?.message];
    };
    const noConnection = { connection: null };
    check(await httpCurrent(), { status: 200, body: noConnection }, "empty HTTP current changed");
    check(result(await mcpCurrent()), noConnection, "empty MCP current changed");

    const rejected = errorOf(await connect({ ...RENTVINE_CREDENTIAL, secret: WRONG_SECRET }));
    check(
      rejected,
      [422, "credential_rejected", "rentvine rejected the credential"],
      "wrong fake credential was not refused",
    );
    check(
      await httpCurrent(),
      { status: 200, body: noConnection },
      "failed connect created a connection",
    );

    const rowCounts = cell.query<{ connections: number; credentials: number }>(
      "select (select count(*) from pms_connections where org_id = ?) as connections, (select count(*) from pms_credentials where org_id = ?) as credentials",
      world.orgId,
      world.orgId,
    );
    check(
      rowCounts.map(({ connections, credentials }) => [connections, credentials]),
      [[0, 0]],
      "failed connect persisted a PMS row",
    );

    const created = await connect();
    assert.ok(created.status === 201, "connect did not create a PMS connection");
    const row = created.body as { id: string; createdAt: string; syncNextAt: string };
    assert.ok(
      typeof row.id === "string" && /^[0-9a-f-]{36}$/.test(row.id),
      "connect gave no connection ID",
    );
    assert.ok(
      Number.isFinite(Date.parse(row.createdAt)) && Number.isFinite(Date.parse(row.syncNextAt)),
      "connect gave no scheduling timestamps",
    );
    check(
      created.body,
      {
        id: row.id,
        kind: "rentvine",
        accountRef: RENTVINE_ACCOUNT,
        status: "active",
        credentialHint: "1170",
        syncNextAt: row.syncNextAt,
        syncFullRequested: true,
        lastSyncedAt: null,
        lastFullSyncAt: null,
        lastError: null,
        createdAt: row.createdAt,
      },
      "connect response changed",
    );

    const credentialRows = cell.query<{ key_id: string; hint: string; sealed: string }>(
      "select key_id, hint, sealed from pms_credentials where org_id = ? and connection_id = ?",
      world.orgId,
      row.id,
    );
    check(
      credentialRows.map(({ key_id, hint }) => [key_id, hint]),
      [["verify", "1170"]],
      "credential was not stored under the sealing key",
    );
    const opened = (() => {
      try {
        const stored = credentialRows[0]?.sealed ?? "";
        const raw = Buffer.from(stored, "base64");
        if (raw.toString("base64") !== stored) throw new Error("non-canonical credential envelope");
        const decipher = createDecipheriv(
          "aes-256-gcm",
          Buffer.from(SEALING_KEY, "base64"),
          raw.subarray(0, 12),
        );
        decipher.setAAD(Buffer.from(`${world.orgId}:${row.id}`));
        decipher.setAuthTag(raw.subarray(-16));
        return parse(
          Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]).toString(
            "utf8",
          ),
        );
      } catch {
        throw new Error("stored PMS credential could not be authenticated");
      }
    })();
    check(
      opened,
      RENTVINE_CREDENTIAL,
      "sealed PMS credential did not match the supplied credential",
    );

    const conflict = errorOf(await connect());
    check(
      conflict,
      [409, "conflict", "the organization already has a live PMS connection; disconnect it first"],
      "second live connection was not refused",
    );

    let health: Current["connection"] = null;
    const pollDeadline = AbortSignal.timeout(20_000);
    while (!pollDeadline.aborted) {
      const current = await httpCurrent(cell.apiKey, pollDeadline);
      assert.ok(current.status === 200, "HTTP current did not answer");
      health = (current.body as Current).connection;
      assert.ok(
        health?.status === "active" && health.error === null,
        "fake sync did not stay healthy",
      );
      if (health.lastSyncedAt !== null) break;
      await setTimeout(250, undefined, { signal: pollDeadline });
    }
    assert.ok(
      health?.lastSyncedAt && Number.isFinite(Date.parse(health.lastSyncedAt)),
      "connection never completed a baseline sync",
    );
    const current = {
      connection: {
        id: row.id,
        kind: "rentvine",
        status: "active",
        lastSyncedAt: health.lastSyncedAt,
        error: null,
      },
    };
    check({ connection: health }, current, "HTTP current did not describe the connected account");
    check(result(await mcpCurrent()), current, "MCP current disagreed with HTTP");
    check(
      await httpCurrent(foreign.apiKey),
      { status: 200, body: noConnection },
      "HTTP current crossed organizations",
    );
    check(
      result(await mcpCurrent(foreign.apiKey)),
      noConnection,
      "MCP current crossed organizations",
    );
    const scopedHttp = errorOf(await httpCurrent(scoped));
    const scopedMcp = await mcpCurrent(scoped);
    check(
      scopedHttp,
      [403, "forbidden", "API key is not authorized for this property"],
      "scoped HTTP current was not refused",
    );
    const { error, result: deniedResult } = scopedMcp.body as {
      error?: { code: number; message: string; data: unknown };
      result?: unknown;
    };
    assert.ok(deniedResult === undefined, "scoped MCP refusal contained a result");
    check(
      [scopedMcp.status, error?.code, error?.message, error?.data],
      [
        200,
        -32000,
        "MCP error -32000: API key is not authorized for this property",
        { code: "forbidden", status: 403 },
      ],
      "scoped MCP current was not refused",
    );
    observe("pmsCurrent", { rejected, conflict, scopedHttp, sealed: true, status: health.status });
  },
};
