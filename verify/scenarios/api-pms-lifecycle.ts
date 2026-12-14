import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { RENTVINE_ACCOUNT, RENTVINE_CREDENTIAL, RENTVINE_ROTATED } from "../fakes/rentvine.js";
import { check, credentialMarkers, parse, pmsClient, type Reply, SEALING_KEY } from "../lib/pms.js";
import type { Scenario } from "../lib/scenario.js";

const base = "/v1/pms/connections";
const badCredential = { ...RENTVINE_ROTATED, secret: "verify-invalid-rotation" };
const evidenceSecrets = credentialMarkers(RENTVINE_CREDENTIAL, RENTVINE_ROTATED, badCredential);

type Health = {
  id: string;
  status: string;
  credentialHint: string | null;
  syncFullRequested: boolean;
  lastSyncedAt: string | null;
  lastFullSyncAt: string | null;
  lastError: string | null;
};

const refusal = (reply: Reply) => {
  const { error } = reply.body as { error?: { code: string; message: string } };
  return [reply.status, error?.code, error?.message];
};

function success(reply: Reply) {
  const { result, error } = reply.body as {
    result?: { isError?: boolean; structuredContent?: unknown; content?: { text?: string }[] };
    error?: unknown;
  };
  assert.ok(reply.status === 200 && result && !result.isError && !error, "PMS MCP request failed");
  return result.structuredContent ?? parse(result.content?.[0]?.text ?? "");
}

export const apiPmsLifecycle: Scenario = {
  name: "api-pms-lifecycle",
  summary:
    "List and read PMS connections, request full sync through both transports, rotate the credential, and disconnect through HTTP and MCP without deleting mirrored records.",
  proves: [
    "api.pms.list",
    "mcp.pms.list",
    "api.pms.get",
    "mcp.pms.get",
    "api.pms.sync",
    "mcp.pms.sync",
    "api.pms.rotate",
    "api.pms.disconnect",
    "mcp.pms.disconnect",
  ],
  line: { kind: "legacy" },
  rentvine: "lifecycle",
  env: { PMS_CREDENTIAL_KEYS: `verify:${SEALING_KEY}` },
  evidenceSecrets,
  checkJournal(journal) {
    const counts = new Map<string, number>();
    for (const { service, method, path, key, outcome } of journal) {
      assert.ok(
        service === "rentvine" && method === "GET" && outcome === "served",
        "unexpected vendor request ecosystem",
      );
      const tuple = `${key} ${path}`;
      counts.set(tuple, (counts.get(tuple) ?? 0) + 1);
    }
    const statuses = "/maintenance/work-order/statuses";
    const expected: Record<string, number> = {
      [`200 ${statuses}`]: 6,
      [`401 ${statuses}`]: 1,
      [`200:rotated ${statuses}`]: 2,
      "200 /tenants": 8,
      "200 /leases/501/tenants": 4,
      "200:rotated /leases/501/tenants": 1,
      "200:rotated /tenants/601": 1,
    };
    for (const path of [
      "/properties/export",
      "/properties/units/export",
      "/leases/export",
      "/maintenance/work-orders",
    ]) {
      expected[`200 ${path}`] = 8;
      expected[`200:rotated ${path}`] = 2;
    }
    const all = Object.entries(expected).map(([tuple, count]) => [
      tuple.replace(" /", " /api/manager/"),
      count,
    ]);
    check([...counts].sort(), all.sort(), "unexpected PMS lifecycle call journal");
  },
  async run({ cell, world, observe }) {
    const tenant = await cell.cliResult(["org", "create", "--name", "Birch Lane Rentals"]);
    assert.ok(tenant.code === 0, "could not create the foreign organization");
    const foreign = parse<{ apiKey: string; orgId: string }>(tenant.stdout);
    assert.ok(
      [cell.apiKey, foreign.apiKey].every(
        (key) => typeof key === "string" && /^tg_live_[\w-]{32}$/.test(key),
      ),
      "PMS test key receipt was invalid",
    );
    const send = pmsClient(cell, [...evidenceSecrets, cell.apiKey, foreign.apiKey]);
    const mcp = (name: string, args: Record<string, unknown>, key = cell.apiKey) =>
      send("POST", "/mcp", key, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });
    const connect = async (key: string) => {
      const reply = await send("POST", base, key, {
        kind: "rentvine",
        accountRef: RENTVINE_ACCOUNT,
        credentials: RENTVINE_CREDENTIAL,
      });
      assert.ok(reply.status === 201, "PMS fixture connection failed");
      const { id } = reply.body as Health;
      assert.ok(typeof id === "string" && /^[0-9a-f-]{36}$/.test(id), "PMS connect returned no ID");
      return id;
    };
    const read = async (id: string, key: string, deadline?: AbortSignal) => {
      const reply = await send("GET", `${base}/${id}`, key, undefined, deadline);
      assert.ok(reply.status === 200, "PMS get failed");
      const health = reply.body as Health;
      assert.ok(
        health.id === id && health.lastError === null,
        "PMS get returned the wrong record or an error",
      );
      return health;
    };
    const waitForSync = async (id: string, key: string, after: string | null, full: boolean) => {
      const deadline = AbortSignal.timeout(25_000);
      while (!deadline.aborted) {
        const health = await read(id, key, deadline);
        assert.ok(health.status === "active", "PMS sync did not stay active");
        const completion = full ? health.lastFullSyncAt : health.lastSyncedAt;
        if (
          typeof completion === "string" &&
          Number.isFinite(Date.parse(completion)) &&
          (after === null || Date.parse(completion) > Date.parse(after)) &&
          !health.syncFullRequested
        )
          return { ...health, completion };
        await setTimeout(200, undefined, { signal: deadline });
      }
      throw new Error("PMS sync did not complete");
    };
    const mirrors = (id: string, orgId: string) =>
      cell
        .query<{
          entity: string;
          external_id: string;
          local_id: string;
          label: string | null;
          gone_at: number | null;
        }>(
          `SELECT x.entity, x.external_id, x.local_id, x.gone_at,
        coalesce(p.name, u.label, r.name, w.title) as label
        FROM external_ids x
        LEFT JOIN properties p ON x.entity = 'property' AND p.id = x.local_id AND p.org_id = x.org_id
        LEFT JOIN units u ON x.entity = 'unit' AND u.id = x.local_id
        LEFT JOIN residents r ON x.entity = 'resident' AND r.id = x.local_id AND r.org_id = x.org_id
        LEFT JOIN work_orders w ON x.entity = 'work_order' AND w.id = x.local_id AND w.org_id = x.org_id
        WHERE x.connection_id = ? AND x.org_id = ? ORDER BY x.entity`,
          id,
          orgId,
        )
        .map(({ entity, external_id, local_id, label, gone_at }) => ({
          entity,
          external_id,
          local_id,
          label,
          gone_at,
        }));
    const mirrorLabels = (rows: ReturnType<typeof mirrors>) =>
      rows.map(({ entity, external_id, label, gone_at }) => [entity, external_id, label, gone_at]);
    const expectedMirrors = (property: string) => [
      ["property", "301", property, null],
      ["resident", "501:601", "Mara Ellis", null],
      ["unit", "401", "7A", null],
      ["work_order", "701", "Replace a hall light", null],
    ];

    const lakeview = await cell.api<{ id: string }>("POST", "/properties", {
      name: "Lakeview Court",
      address: "340 Cedar Avenue, Springfield, IL 62701",
    });
    const localUnit = await cell.api<{ id: string }>("POST", `/properties/${lakeview.id}/units`, {
      label: "#7A",
    });

    const id = await connect(cell.apiKey);
    const baseline = await waitForSync(id, cell.apiKey, null, true);
    const initialMirrors = mirrors(id, world.orgId);
    check(
      mirrorLabels(initialMirrors),
      expectedMirrors("Lakeview Court"),
      "fake baseline did not mirror all records",
    );
    check(
      initialMirrors
        .filter(({ entity }) => entity === "property" || entity === "unit")
        .map(({ entity, local_id }) => [entity, local_id]),
      [
        ["property", lakeview.id],
        ["unit", localUnit.id],
      ],
      "mirror did not link the existing property and the unit labeled #7A",
    );

    const expected = await read(id, cell.apiKey);
    check(success(await mcp("pms_get", { id })), expected, "PMS get differed across transports");
    const list = { items: [expected] };
    check(
      await send("GET", base, cell.apiKey),
      { status: 200, body: list },
      "HTTP PMS list did not match get",
    );
    check(success(await mcp("pms_list", {})), list, "MCP PMS list did not match get");
    check(
      await send("GET", base, foreign.apiKey),
      { status: 200, body: { items: [] } },
      "foreign HTTP list crossed tenants",
    );
    check(
      success(await mcp("pms_list", {}, foreign.apiKey)),
      { items: [] },
      "foreign MCP list crossed tenants",
    );
    check(
      refusal(await send("GET", `${base}/${id}`, foreign.apiKey)),
      [404, "not_found", "PMS connection not found"],
      "foreign HTTP PMS get crossed tenants",
    );
    const foreignGet = await mcp("pms_get", { id }, foreign.apiKey);
    const foreignGetBody = foreignGet.body as { result?: unknown; error?: unknown };
    check(
      [foreignGet.status, foreignGetBody.result, foreignGetBody.error],
      [
        200,
        undefined,
        {
          code: -32000,
          message: "MCP error -32000: PMS connection not found",
          data: { code: "not_found", status: 404 },
        },
      ],
      "foreign MCP PMS get crossed tenants",
    );

    const httpSync = await send("POST", `${base}/${id}/sync`, cell.apiKey, { full: true });
    assert.ok(
      httpSync.status === 202 &&
        (httpSync.body as Health).id === id &&
        (httpSync.body as Health).syncFullRequested,
      "HTTP full sync was not accepted",
    );
    const httpDone = await waitForSync(id, cell.apiKey, baseline.completion, true);
    const mcpSync = success(await mcp("pms_sync", { id, full: true })) as Health;
    assert.ok(mcpSync.id === id && mcpSync.syncFullRequested, "MCP full sync was not accepted");
    const mcpDone = await waitForSync(id, cell.apiKey, httpDone.completion, true);
    check(mirrors(id, world.orgId), initialMirrors, "repeat full sync changed the mirror rows");

    const stored = () =>
      cell.query<{ seal: string }>(
        "select sealed as seal from pms_credentials where org_id = ? and connection_id = ?",
        world.orgId,
        id,
      );
    const oldSeal = stored()[0]?.seal;
    assert.ok(typeof oldSeal === "string" && oldSeal.length > 0, "initial seal missing");
    const rotate = (credentials: typeof RENTVINE_CREDENTIAL) =>
      send("POST", `${base}/${id}/credentials`, cell.apiKey, { credentials });
    check(
      refusal(await rotate(badCredential)),
      [422, "credential_rejected", "rentvine rejected the credential"],
      "bad rotation was not refused",
    );
    assert.ok(stored()[0]?.seal === oldSeal, "bad rotation changed the existing seal");
    const rotated = await rotate(RENTVINE_ROTATED);
    assert.ok(
      rotated.status === 200 &&
        (rotated.body as Health).id === id &&
        (rotated.body as Health).credentialHint === "2270",
      "rotation did not change the credential hint",
    );
    assert.ok(
      stored().length === 1 && stored()[0]?.seal !== oldSeal,
      "rotation did not replace the seal",
    );
    await waitForSync(id, cell.apiKey, mcpDone.lastSyncedAt, false);
    const updated = mirrors(id, world.orgId);
    check(
      mirrorLabels(updated),
      expectedMirrors("Lakeview West"),
      "rotated credentials were not used by the worker",
    );
    check(
      updated.map(({ local_id }) => local_id),
      initialMirrors.map(({ local_id }) => local_id),
      "rotation changed local mirror identity",
    );

    check(
      await send("DELETE", `${base}/${id}`, cell.apiKey),
      { status: 204, body: null },
      "HTTP disconnect did not return 204",
    );
    const disconnected = await read(id, cell.apiKey);
    assert.ok(
      disconnected.status === "disconnected" && disconnected.credentialHint === null,
      "HTTP disconnect did not change health",
    );
    check(stored().length, 0, "HTTP disconnect did not remove the credential");
    check(mirrors(id, world.orgId), updated, "HTTP disconnect did not preserve mirrors");
    check(
      await send("GET", base, cell.apiKey),
      { status: 200, body: { items: [disconnected] } },
      "HTTP list omitted disconnected history",
    );
    check(
      success(await mcp("pms_list", {})),
      { items: [disconnected] },
      "MCP list omitted disconnected history",
    );
    check(
      refusal(await send("POST", `${base}/${id}/sync`, cell.apiKey, { full: true })),
      [409, "conflict", "a disconnected connection cannot be refreshed"],
      "disconnected connection allowed a sync",
    );

    const otherId = await connect(foreign.apiKey);
    await waitForSync(otherId, foreign.apiKey, null, true);
    const otherMirrors = mirrors(otherId, foreign.orgId);
    check(
      mirrorLabels(otherMirrors),
      expectedMirrors("Lakeview Court"),
      "second lifecycle did not have live mirrors",
    );
    check(
      success(await mcp("pms_disconnect", { id: otherId }, foreign.apiKey)),
      null,
      "MCP disconnect did not return null",
    );
    const otherDisconnected = await read(otherId, foreign.apiKey);
    assert.ok(
      otherDisconnected.status === "disconnected" && otherDisconnected.credentialHint === null,
      "MCP disconnect did not change health",
    );
    check(
      cell.query<{ n: number }>(
        "select count(*) as n from pms_credentials where connection_id = ?",
        otherId,
      )[0]?.n,
      0,
      "MCP disconnect retained a credential",
    );
    check(mirrors(otherId, foreign.orgId), otherMirrors, "MCP disconnect removed mirrors");
    const hiddenCount = cell.query<{ n: number }>(
      "select count(*) as n from work_orders where external_ref = '702'",
    )[0]?.n;
    check(hiddenCount, 0, "a shared order with missing isInternal was mirrored");

    observe("pmsLifecycle", {
      mirrored: mirrorLabels(updated),
      missingVisibilityOrders: hiddenCount,
      fullSyncs: 2,
      rotatedHint: "2270",
      disconnected: [disconnected.status, otherDisconnected.status],
    });
  },
};
