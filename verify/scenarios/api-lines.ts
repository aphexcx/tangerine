import assert from "node:assert/strict";
import { LINE_RESOURCE, OTHER_LINE_RESOURCE } from "../fakes/line-bridge.js";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

const base = "/lines";
const linePath = `${base}/${LINE_RESOURCE}`;
const missingWrite = "A valid Idempotency-Key is required";

export const apiLines: Scenario = {
  name: "api-lines",
  summary:
    "List, read, save and publish a line through the signed control-plane bridge over HTTP and MCP. Read applied status separately; publishing does not mean the runtime loaded the revision.",
  proves: [
    "api.lines.list",
    "mcp.lines.list",
    "api.lines.get",
    "mcp.lines.get",
    "api.lines.save-draft",
    "mcp.lines.save-draft",
    "api.lines.publish",
    "mcp.lines.publish",
    "api.lines.get-applied",
    "mcp.lines.get-applied",
  ],
  line: { kind: "legacy" },
  controlPlane: true,
  async run({ cell, world, observe }) {
    const { orgId, propertyId } = world;
    const rawReceipt = await cell.cli([
      "apikey",
      "create",
      "--org",
      orgId,
      "--name",
      "line-editor",
      "--scopes",
      "read,write,admin",
      "--property-ids",
      propertyId,
    ]);
    const { apiKey: scopedKey, apiKeyId: scopedKeyId } = (() => {
      try {
        const receipt = JSON.parse(rawReceipt);
        if (typeof receipt.apiKey === "string" && typeof receipt.apiKeyId === "string")
          return { apiKey: String(receipt.apiKey), apiKeyId: String(receipt.apiKeyId) };
      } catch {}
      throw new Error("invalid scoped key issuance receipt");
    })();
    const bootstrapKeyId = cell.query<{ id: string }>(
      "select id from api_keys where org_id = ? and name = 'bootstrap'",
      orgId,
    )[0]?.id;
    assert.ok(bootstrapKeyId);
    const fixture = await fetch(`${cell.harness.fakesUrl}/__verify/line-bridge`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-verify-token": cell.harness.controlToken,
      },
      body: JSON.stringify({ orgId, propertyId, bootstrapKeyId, scopedKeyId }),
    });
    assert.equal(fixture.status, 204);
    const send = async (
      method: string,
      path: string,
      { body, key = cell.apiKey, replay }: { body?: unknown; key?: string; replay?: string } = {},
    ) => {
      const reply = await fetch(`${cell.url}/v1${path}`, {
        method,
        headers: {
          host: PUBLIC_HOST,
          authorization: `Bearer ${key}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(replay ? { "idempotency-key": replay } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: reply.status, body: (await reply.json()) as unknown };
    };
    const failed = ({ status, body }: Awaited<ReturnType<typeof send>>) => {
      const { error } = body as { error?: { code?: string; message?: string } };
      return [status, error?.code, error?.message];
    };
    const listed = {
      lines: [{ resourceId: LINE_RESOURCE, phoneNumber: "+12025550115", propertyId }],
      nextCursor: "next+page",
    };
    const second = {
      lines: [{ resourceId: OTHER_LINE_RESOURCE, phoneNumber: "+12025550116", propertyId: null }],
      nextCursor: null,
    };
    const httpList = await send("GET", "/lines?limit=1");
    const httpNext = await send("GET", "/lines?limit=1&cursor=next%2Bpage");
    assert.deepEqual(httpList, { status: 200, body: listed });
    assert.deepEqual(httpNext, { status: 200, body: second });
    assert.deepEqual(await cell.mcp("lines_list", { limit: 1 }), listed);
    assert.deepEqual(await cell.mcp("lines_list", { limit: 1, cursor: "next+page" }), second);
    const scopedList = { ...listed, nextCursor: null };
    assert.deepEqual(await send("GET", base, { key: scopedKey }), {
      status: 200,
      body: scopedList,
    });
    assert.deepEqual(await cell.mcp("lines_list", {}, scopedKey), scopedList);

    const id = LINE_RESOURCE;
    const runtime = { state: "unknown", line: null, unavailableDocuments: false };
    const appliedStatus = { resourceId: id, applied: null, appliedStatus: "unknown", runtime };
    const revision = (n: number) => ({
      schemaVersion: 1,
      lineId: "front-desk",
      propertyId,
      revision: n,
      name: "Front desk",
      workflows: [
        {
          id: "emergency",
          kind: "builtin",
          builtinId: "emergencies",
          version: 1,
          enabled: true,
          identification: "not_needed",
          collectionIds: [],
        },
      ],
    });
    const initial = { ...appliedStatus, version: 0, draft: null, published: null };
    assert.deepEqual(await send("GET", linePath), { status: 200, body: initial });
    assert.deepEqual(await cell.mcp("lines_get", { id }), initial);
    const checkApplied = async (publishedRevision: number | null) => {
      const expected = { ...appliedStatus, publishedRevision };
      assert.deepEqual(await send("GET", `${linePath}/applied`), { status: 200, body: expected });
      assert.deepEqual(await cell.mcp("lines_get_applied", { id }), expected);
    };
    await checkApplied(null);

    const draft1 = { line: revision(1), expectedVersion: 0 };
    const saved1 = { ...initial, version: 1, draft: revision(1) };
    const scopedWrite = { body: draft1, key: scopedKey, replay: "draft-one" };
    const draftPath = `${linePath}/draft`;
    const publishPath = `${linePath}/publish`;
    assert.deepEqual(await send("PUT", draftPath, scopedWrite), { status: 200, body: saved1 });
    assert.deepEqual(
      await cell.mcp("lines_save_draft", { id, ...draft1, idempotencyKey: "draft-one" }, scopedKey),
      saved1,
    );
    const collision = failed(await send("PUT", draftPath, { body: draft1, replay: "draft-one" }));
    assert.deepEqual(collision, [
      409,
      "conflict",
      "Line configuration or idempotency key conflict",
    ]);
    await checkApplied(null);

    const published1 = { ...saved1, version: 2, published: revision(1) };
    assert.deepEqual(
      await cell.mcp("lines_publish", { id, expectedVersion: 1, idempotencyKey: "publish-one" }),
      published1,
    );
    await checkApplied(1);
    const draft2 = { line: revision(2), expectedVersion: 2 };
    const saved2 = { ...published1, version: 3, draft: revision(2) };
    assert.deepEqual(
      await cell.mcp("lines_save_draft", { id, ...draft2, idempotencyKey: "draft-two" }),
      saved2,
    );
    const published2 = { ...saved2, version: 4, published: revision(2) };
    assert.deepEqual(
      await send("POST", publishPath, { body: { expectedVersion: 3 }, replay: "publish-two" }),
      { status: 200, body: published2 },
    );
    await checkApplied(2);
    assert.deepEqual(await send("GET", linePath), { status: 200, body: published2 });
    assert.deepEqual(await cell.mcp("lines_get", { id }), published2);

    const noKey = failed(await send("POST", publishPath, { body: { expectedVersion: 4 } }));
    const noMcpKey = await cell.mcpRejection(
      "lines_publish",
      { id, expectedVersion: 4 },
      cell.apiKey,
      { message: true },
    );
    assert.deepEqual(noKey, [400, "invalid_idempotency_key", missingWrite]);
    assert.deepEqual(noMcpKey, {
      rpc: -32000,
      code: "invalid_idempotency_key",
      status: 400,
      fields: null,
      message: `MCP error -32000: ${missingWrite}`,
    });
    const invalid = { ...revision(3), workflows: [] };
    const invalidDraft = failed(
      await send("PUT", draftPath, {
        body: { expectedVersion: 4, line: invalid },
        replay: "invalid",
      }),
    );
    assert.deepEqual(invalidDraft, [
      422,
      "validation_failed",
      "Invalid line revision or routing destination",
    ]);
    const invalidMcp = await cell.mcpRejection(
      "lines_save_draft",
      { id, expectedVersion: 4, line: invalid, idempotencyKey: "invalid" },
      cell.apiKey,
      { message: true },
    );
    assert.deepEqual(invalidMcp, {
      rpc: -32000,
      code: "validation_failed",
      status: 422,
      fields: null,
      message: "MCP error -32000: Invalid line revision or routing destination",
    });
    const ordinary = await send("POST", "/properties", { body: [] });
    const lineSchema = await send("PUT", draftPath, { body: [], replay: "schema" });
    const { error: ordinaryError } = ordinary.body as { error: Record<string, unknown> };
    const { error: lineError } = lineSchema.body as { error: Record<string, unknown> };
    assert.deepEqual(
      [
        ordinary.status,
        ordinaryError.code,
        ordinaryError.message,
        Object.keys(ordinaryError).sort(),
      ],
      [422, "validation_error", "invalid request body", ["code", "details", "message"]],
    );
    assert.deepEqual(
      [lineSchema.status, lineError.code, lineError.message, Object.keys(lineError).sort()],
      [422, "validation_error", "invalid request body", ["code", "fields", "message", "requestId"]],
    );
    assert.equal(typeof lineError.requestId, "string");
    assert.deepEqual(lineError.fields, ordinaryError.details);
    const state = await fetch(`${cell.harness.fakesUrl}/__verify/state`, {
      headers: { "x-verify-token": cell.harness.controlToken },
    });
    assert.equal(state.status, 200);
    const { journal } = (await state.json()) as {
      journal: {
        service: string;
        method: string;
        path: string;
        outcome: string;
        detail?: { keyId?: string; idempotencyKey?: string | null };
      }[];
    };
    const requests = journal.map(({ service, method, path, outcome, detail }) => [
      service,
      method,
      path,
      outcome,
      detail?.keyId === bootstrapKeyId
        ? "bootstrap"
        : detail?.keyId === scopedKeyId
          ? "scoped"
          : "unexpected",
      detail?.idempotencyKey,
    ]);
    const expectedRequests = (
      count: number,
      method: string,
      path: string,
      actor = "bootstrap",
      idempotencyKey: string | null = null,
    ) =>
      Array.from({ length: count }, () => [
        "control-plane",
        method,
        `/api/cell${path}`,
        "served",
        actor,
        idempotencyKey,
      ]);
    assert.deepEqual(
      requests.sort(),
      [
        ...expectedRequests(2, "GET", "/lines?limit=1"),
        ...expectedRequests(2, "GET", "/lines?limit=1&cursor=next%2Bpage"),
        ...expectedRequests(2, "GET", "/lines?limit=20", "scoped"),
        ...expectedRequests(4, "GET", linePath),
        ...expectedRequests(8, "GET", `${linePath}/applied`),
        ...expectedRequests(2, "PUT", draftPath, "scoped", "draft-one"),
        ...expectedRequests(1, "PUT", draftPath, "bootstrap", "draft-one"),
        ...expectedRequests(1, "PUT", draftPath, "bootstrap", "draft-two"),
        ...expectedRequests(1, "POST", publishPath, "bootstrap", "publish-one"),
        ...expectedRequests(1, "POST", publishPath, "bootstrap", "publish-two"),
      ].sort(),
    );
    observe("lines", {
      pages: [listed.lines[0]?.resourceId, second.lines[0]?.resourceId],
      scopedCount: scopedList.lines.length,
      versions: [saved1.version, published1.version, saved2.version, published2.version],
      appliedStatus: appliedStatus.appliedStatus,
      collision,
      noKey,
      noMcpKey,
      invalidDraft,
      invalidMcp,
    });
  },
};
