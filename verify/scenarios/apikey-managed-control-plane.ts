import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { managedWriteAssertion } from "../lib/managed.js";
import type { Scenario } from "../lib/scenario.js";

type Minted = { apiKeyId: string; apiKey: string; scopes: string[]; propertyIds: string[] | null };
type Claims = { keyId: string; orgId: string; scopes: string[]; propertyIds: string[] | null };
type Report = { number: string; status: string; publicReply?: string | null; message?: string };

const UNKNOWN_PROPERTY = "00000000-0000-4000-8000-0000000000bb";
const REPORT = "R-ABCDEFGHJKLM";

export const apikeyManagedControlPlane: Scenario = {
  name: "apikey-managed-control-plane",
  summary:
    "The control plane mints a property-scoped key on the managed-private listener with a service-issued key and a signed write assertion, and that key's property list reaches the control plane on bridged report operations over HTTP and MCP.",
  proves: ["keys.property-scoped.mint.managed", "keys.property-scoped.control-plane"],
  line: { kind: "legacy" },
  controlPlane: true,
  managedListener: true,
  async run({ cell, world, observe }) {
    const home = world.propertyId;
    const issued = await cell.imageResult(
      [
        "sh",
        "-c",
        'set -e; mkdir -p -m 700 /home/app/receipts; node dist/cli.js service-key generation --org "$ORG" --generation 1 >/dev/null; node dist/cli.js service-key issue --org "$ORG" --generation 1 --operation-id "$OP" --receipt-dir /home/app/receipts >/dev/null; cat "/home/app/receipts/$OP.json"',
      ],
      undefined,
      { TANGERINE_EXPERIMENTAL_SERVICE_ISSUANCE: "1", ORG: world.orgId, OP: randomUUID() },
    );
    assert.equal(issued.code, 0, `service key issuance failed: ${issued.stderr.slice(0, 400)}`);
    const service = (() => {
      try {
        return JSON.parse(issued.stdout) as { apiKey: string; keyId: string; scopes: string[] };
      } catch {
        throw new Error("service key receipt is not JSON");
      }
    })();
    assert.deepEqual(service.scopes, ["read", "write"]);

    const managed = async (
      key: string,
      body: unknown,
      assertion: (raw: string) => string | undefined,
    ) => {
      const raw = JSON.stringify(body);
      const token = assertion(raw);
      const response = await fetch(`${cell.managedUrl}/v1/api-keys`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          ...(token ? { "x-tangerine-write-assertion": token } : {}),
        },
        body: raw,
      });
      const parsed = (await response.json()) as { apiKey?: unknown };
      return { status: response.status, body: parsed.apiKey === undefined ? parsed : "minted" };
    };
    const signedAs = (orgId: string, offsetSeconds: number) => (raw: string) =>
      managedWriteAssertion(cell.harness.controlToken, {
        nowSeconds: Math.floor(cell.now() / 1000) + offsetSeconds,
        orgId,
        method: "POST",
        path: "/v1/api-keys",
        body: raw,
      });
    const signed = signedAs(world.orgId, 0);
    const mintBody = JSON.stringify({
      name: "Maple Court desk",
      scopes: ["read", "write"],
      propertyIds: [home],
    });
    const mintResponse = await fetch(`${cell.managedUrl}/v1/api-keys`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${service.apiKey}`,
        "content-type": "application/json",
        "x-tangerine-write-assertion": signed(mintBody),
      },
      body: mintBody,
    });
    const key = (await mintResponse.json()) as Minted & { error?: unknown };
    assert.equal(mintResponse.status, 201, JSON.stringify(key.error ?? null).slice(0, 400));
    assert.deepEqual(
      [typeof key.apiKey, key.scopes, key.propertyIds],
      ["string", ["read", "write"], [home]],
    );
    const mintedRow = cell.query<{ org_id: string; property_ids: string }>(
      "select org_id, property_ids from api_keys where id = ?",
      key.apiKeyId,
    );
    assert.deepEqual(
      mintedRow.map((row) => [row.org_id, row.property_ids]),
      [[world.orgId, JSON.stringify([home])]],
    );

    const other = JSON.parse(await cell.cli(["org", "create", "--name", "Birch Lane Rentals"])) as {
      orgId: string;
      apiKey: string;
    };
    const foreign = await fetch(`${cell.url}/v1/properties`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${other.apiKey}`,
        host: "verify.invalid",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "Birch Lane", address: "5 Birch Lane, Springfield, IL 62701" }),
    }).then(async (r) => (await r.json()) as { id: string });
    const refusals = {
      foreign: await managed(
        service.apiKey,
        { name: "x", propertyIds: [home, foreign.id] },
        signed,
      ),
      unknown: await managed(
        service.apiKey,
        { name: "x", propertyIds: [home, UNKNOWN_PROPERTY] },
        signed,
      ),
      unsigned: await managed(service.apiKey, { name: "x", propertyIds: [home] }, () => undefined),
      wrongBody: await managed(service.apiKey, { name: "x", propertyIds: [home] }, () =>
        signed(JSON.stringify({ name: "y", propertyIds: [home] })),
      ),
      crossOrg: await managed(
        service.apiKey,
        { name: "x", propertyIds: [home] },
        signedAs(other.orgId, 0),
      ),
      expired: await managed(
        service.apiKey,
        { name: "x", propertyIds: [home] },
        signedAs(world.orgId, -120),
      ),
      orgKey: await managed(cell.apiKey, { name: "x", propertyIds: [home] }, signed),
    };
    const replayBody = { name: "Replay", propertyIds: [home] };
    const replayToken = signed(JSON.stringify(replayBody));
    const firstReplay = await managed(service.apiKey, replayBody, () => replayToken);
    const secondReplay = await managed(service.apiKey, replayBody, () => replayToken);
    const replay = [
      firstReplay.status,
      secondReplay.status,
      (secondReplay.body as { error?: unknown }).error ?? secondReplay.body,
    ];
    const invalidAssertion = {
      status: 401,
      body: { error: { code: "unauthorized", message: "invalid managed write assertion" } },
    };
    const invalidKey = {
      status: 401,
      body: { error: { code: "unauthorized", message: "missing or invalid API key" } },
    };
    const notOwned = {
      status: 422,
      body: {
        error: {
          code: "validation_error",
          message: "property-ids must name properties of this organization",
          details: [
            {
              message: "property-ids must name properties of this organization",
              path: ["property-ids"],
            },
          ],
        },
      },
    };
    assert.deepEqual(refusals, {
      foreign: notOwned,
      unknown: notOwned,
      unsigned: invalidAssertion,
      wrongBody: invalidAssertion,
      crossOrg: invalidAssertion,
      expired: invalidAssertion,
      orgKey: invalidKey,
    });
    assert.deepEqual(replay, [201, 401, invalidAssertion.body.error]);
    const publicMint = await fetch(`${cell.url}/v1/api-keys`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${service.apiKey}`,
        host: "verify.invalid",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "x", propertyIds: [home] }),
    });
    const publicBody = (await publicMint.json()) as { apiKey?: unknown };
    const publicRefusal = {
      status: publicMint.status,
      body: publicBody.apiKey === undefined ? publicBody : "minted",
    };
    const mintedByName = cell.query<{ name: string; count: number }>(
      "select name, count(*) as count from api_keys where name in ('x', 'Replay') group by name order by name",
    );
    assert.deepEqual(
      mintedByName.map(({ name, count }) => [name, count]),
      [["Replay", 1]],
    );

    const as = async (k: string, method: string, path: string, body?: unknown) => {
      const response = await fetch(`${cell.url}/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${k}`,
          host: "verify.invalid",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as unknown };
    };
    assert.deepEqual(publicRefusal, invalidKey);
    const annex = await cell.api<{ id: string }>("POST", "/properties", {
      name: "Maple Court Annex",
      address: "102 Maple Street, Springfield, IL 62701",
    });
    const listed = await as(key.apiKey, "GET", "/properties");
    const held = {
      listed: [
        listed.status,
        (listed.body as { items: { id: string }[] }).items.map(({ id }) => id),
      ],
      annex: (await as(key.apiKey, "GET", `/properties/${annex.id}`)).status,
      home: (await as(key.apiKey, "GET", `/properties/${home}`)).status,
    };
    assert.deepEqual(held, { listed: [200, [home]], annex: 403, home: 200 });

    const report = {
      summary: "Synthetic report from verification",
      description: "Synthetic description",
      operation: "reports.create",
      requestIds: ["req-verify-1"],
      expected: "Synthetic expected",
      actual: "Synthetic actual",
      severity: "question",
    };
    const bridged = {
      scopedGetHttp: await as(key.apiKey, "GET", `/reports/${REPORT}`),
      scopedGetMcp: await cell.mcp<Report>("reports_get", { number: REPORT }, key.apiKey),
      scopedCreateHttp: await as(key.apiKey, "POST", "/reports", report),
      scopedCreateMcp: await cell.mcp<Report>("reports_create", report, key.apiKey),
      orgGetHttp: await as(cell.apiKey, "GET", `/reports/${REPORT}`),
    };
    const fetched = { number: REPORT, status: "received", publicReply: null };
    assert.deepEqual(bridged, {
      scopedGetHttp: { status: 200, body: fetched },
      scopedGetMcp: fetched,
      scopedCreateHttp: {
        status: 200,
        body: { number: "R-VERIFYREPORT", status: "received", message: "Report received" },
      },
      scopedCreateMcp: { number: "R-VERIFYREPORT", status: "received", message: "Report received" },
      orgGetHttp: { status: 200, body: fetched },
    });
    const response = await fetch(`${cell.harness.fakesUrl}/__verify/state`, {
      headers: { "x-verify-token": cell.harness.controlToken },
    });
    const { journal } = (await response.json()) as {
      journal: { service: string; method: string; path: string; outcome: string; detail: Claims }[];
    };
    const keyNames = new Map(
      cell
        .query<{ id: string; name: string }>(
          "select id, name from api_keys where org_id = ?",
          world.orgId,
        )
        .map(({ id, name }) => [id, name]),
    );
    const forwarded = journal
      .filter(({ service }) => service === "control-plane")
      .map(({ method, path, outcome, detail }) => [
        method,
        path,
        outcome,
        keyNames.get(detail.keyId) ?? "unknown key",
        detail.orgId === world.orgId,
        detail.scopes,
        detail.propertyIds,
      ]);
    const reportPath = `/api/cell/reports/${REPORT}`;
    assert.deepEqual(forwarded, [
      ["GET", reportPath, "served", "Maple Court desk", true, ["read", "write"], [home]],
      ["GET", reportPath, "served", "Maple Court desk", true, ["read", "write"], [home]],
      ["POST", "/api/cell/reports", "served", "Maple Court desk", true, ["read", "write"], [home]],
      ["POST", "/api/cell/reports", "served", "Maple Court desk", true, ["read", "write"], [home]],
      ["GET", reportPath, "served", "bootstrap", true, ["read", "write", "admin"], null],
    ]);
    observe("managedControlPlane", { refusals, replay, publicRefusal, held, bridged, forwarded });
  },
};
