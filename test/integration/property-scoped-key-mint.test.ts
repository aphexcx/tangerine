import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli.js";
import { loadConfig } from "../../src/config.js";
import { apiKeys, serviceIssuances } from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import type { Env } from "../../src/http/app.js";
import { createApp } from "../../src/http/app.js";
import { hashApiKey } from "../../src/http/auth.js";
import { errorHandler } from "../../src/http/errors.js";
import { managedApiKeyRoutes } from "../../src/http/managed-api-keys.js";
import { createMcpApp } from "../../src/mcp/http.js";
import { createMcpHandler } from "../../src/mcp/server.js";
import { operationById } from "../../src/operations/registry.js";
import { runOperation } from "../../src/operations/run.js";
import type { Actor, OperationServices, Scope } from "../../src/operations/types.js";
import { createApiKey } from "../../src/storage/api-keys.js";
import { createProperty } from "../../src/storage/properties.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

process.env.TANGERINE_DB_PATH = TEST_DATABASE_PATH;
process.env.NODE_ENV = "test";

const { db, sqlite } = testDb();
const secret = randomBytes(32);
const log = pino({ level: "silent" });
const config = loadConfig({
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "http://localhost:3000",
  TANGERINE_DB_PATH: TEST_DATABASE_PATH,
  ANTHROPIC_API_KEY: "test",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test",
  MANAGED_WRITE_ASSERTION_SECRET: secret.toString("base64url"),
});
const services: OperationServices = {
  triage: { run: vi.fn() } as unknown as OperationServices["triage"],
  metrics: { record: vi.fn() } as unknown as OperationServices["metrics"],
  pmsRegistry: new Map() as OperationServices["pmsRegistry"],
};
const deps = {
  config,
  log,
  db,
  metrics: services.metrics,
  telemetry: null,
  anthropic: {} as Deps["anthropic"],
  twilio: null,
  callStore: {} as Deps["callStore"],
  voiceAgentFactory: {} as Deps["voiceAgentFactory"],
  triage: services.triage,
  pmsRegistry: services.pmsRegistry,
} as Deps;
const managed = new Hono<Env>();
managed.onError(errorHandler(log));
managed.route("/v1", managedApiKeyRoutes(deps));
const api = createApp(deps);

beforeEach(() => truncateAll(db));
afterAll(() => sqlite.close());

const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const REFERENCE_REFUSAL = {
  code: "validation_error",
  message: "property-ids must name properties of this organization",
  details: [
    { path: ["property-ids"], message: "property-ids must name properties of this organization" },
  ],
};
const MINT_REFUSAL = {
  code: "forbidden",
  message: "An organization-wide key is required to mint an API key",
};

async function cli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const capture = (sink: string[]) =>
    ((chunk: string) => {
      sink.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capture(out));
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(capture(err));
  try {
    return { code: await main(argv), stdout: out.join(""), stderr: err.join("") };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

async function managedKey(orgId: string, apiKey: string, scopes: Scope[]) {
  const [key] = await db
    .select()
    .from(apiKeys)
    .where(eq(apiKeys.keyHash, hashApiKey(apiKey)));
  if (!key) throw new Error("missing key");
  await db.insert(serviceIssuances).values({
    operationId: randomUUID(),
    orgId,
    generation: 1,
    scopes: JSON.stringify(scopes),
    keyId: key.id,
    keyHash: key.keyHash,
    receiptDir: "/data/receipts",
    cleaned: 1,
  });
  await db.update(apiKeys).set({ scopes }).where(eq(apiKeys.id, key.id));
}

function assertion(orgId: string, body: string) {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iat: now,
      exp: now + 55,
      jti: randomBytes(16).toString("base64url"),
      tenantId: "tenant",
      orgId,
      userId: "user",
      method: "POST",
      path: "/v1/api-keys",
      bodySha256: createHash("sha256").update(body).digest("hex"),
      idempotencyKey: null,
    }),
  ).toString("base64url");
  return `v1.${payload}.${createHmac("sha256", secret).update(`v1.${payload}`).digest("base64url")}`;
}

async function managedMint(orgId: string, apiKey: string, payload: unknown, signed = payload) {
  const body = JSON.stringify(payload);
  const reply = await managed.request("/v1/api-keys", {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      "x-tangerine-write-assertion": assertion(orgId, JSON.stringify(signed)),
    },
    body,
  });
  return { status: reply.status, body: (await reply.json()) as Record<string, unknown> };
}

function stdioActor(orgId: string): Actor {
  return {
    surface: "mcp",
    orgId,
    keyId: null,
    scopes: ["read", "write", "admin"],
    propertyIds: null,
  };
}

async function stdioMint(orgId: string, args: Record<string, unknown>) {
  const reply = (await createMcpHandler({ db, config, log, services }).handle(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "apikey_create", arguments: args },
    },
    stdioActor(orgId),
  )) as {
    result?: { structuredContent?: Record<string, unknown>; isError?: boolean };
    error?: { code: number; message: string; data?: { code?: string; status?: number } };
  };
  return reply;
}

async function storedPropertyIds(id: string) {
  const row = await db.query.apiKeys.findFirst({ where: eq(apiKeys.id, id) });
  return row?.propertyIds;
}

async function get(key: string, path: string) {
  const reply = await api.request(`/v1${path}`, { headers: { authorization: `Bearer ${key}` } });
  return { status: reply.status, body: (await reply.json()) as Record<string, unknown> };
}

describe("minting a property-scoped key", () => {
  it("mints through the CLI, deduplicates the list and shows it in apikey list", async () => {
    const org = await seedOrg(db, { phoneNumber: null });
    const second = await createProperty(db, org.orgId, { name: "Oak Row", address: "2 Oak Row" });
    const created = await cli([
      "apikey",
      "create",
      "--org",
      org.orgId,
      "--name",
      "front-desk",
      "--scopes",
      "read",
      "--property-ids",
      `${org.propertyId},${second.id},${org.propertyId}`,
    ]);
    expect(created.code, created.stderr).toBe(0);
    const minted = JSON.parse(created.stdout) as {
      apiKeyId: string;
      apiKey: string;
      scopes: string[];
      propertyIds: string[];
    };
    expect(minted.scopes).toEqual(["read"]);
    expect(minted.propertyIds).toEqual([org.propertyId, second.id]);
    expect(await storedPropertyIds(minted.apiKeyId)).toEqual([org.propertyId, second.id]);
    const listed = await cli(["apikey", "list", "--org", org.orgId]);
    expect(JSON.parse(listed.stdout).items).toContainEqual(
      expect.objectContaining({ id: minted.apiKeyId, propertyIds: [org.propertyId, second.id] }),
    );
    const unscoped = await cli(["apikey", "create", "--org", org.orgId, "--name", "plain"]);
    expect(Object.keys(JSON.parse(unscoped.stdout)).sort()).toEqual([
      "apiKey",
      "apiKeyId",
      "scopes",
    ]);
  });

  it("mints through the stdio MCP tool with an array", async () => {
    const org = await seedOrg(db, { phoneNumber: null });
    const reply = await stdioMint(org.orgId, {
      name: "agent",
      "property-ids": [org.propertyId],
    });
    expect(reply.error).toBeUndefined();
    const minted = reply.result?.structuredContent as { apiKeyId: string; propertyIds: string[] };
    expect(minted.propertyIds).toEqual([org.propertyId]);
    expect(await storedPropertyIds(minted.apiKeyId)).toEqual([org.propertyId]);
  });

  it("mints through the managed route with the read and write service key and lists the property ids", async () => {
    const org = await seedOrg(db, { phoneNumber: null });
    await managedKey(org.orgId, org.apiKey, ["read", "write"]);
    const reply = await managedMint(org.orgId, org.apiKey, {
      name: "console",
      scopes: ["read"],
      propertyIds: [org.propertyId, org.propertyId],
    });
    expect(reply.status).toBe(201);
    expect(reply.body.propertyIds).toEqual([org.propertyId]);
    const wide = await managedMint(org.orgId, org.apiKey, { name: "console-wide" });
    expect(wide.status).toBe(201);
    expect(Object.keys(wide.body).sort()).toEqual(["apiKey", "apiKeyId", "scopes"]);
    const listed = await managed.request("/v1/api-keys", {
      headers: { authorization: `Bearer ${org.apiKey}` },
    });
    expect(((await listed.json()) as { items: unknown[] }).items).toContainEqual(
      expect.objectContaining({ id: reply.body.apiKeyId, propertyIds: [org.propertyId] }),
    );
  });
});

describe("refusing a property-scoped mint", () => {
  it("is reachable only from the local operator and the asserted managed route", async () => {
    const org = await seedOrg(db, { phoneNumber: null });
    const op = operationById("apikey.create");
    if (!op) throw new Error("apikey.create is not registered");
    expect(op.localOnly).toBe(true);
    expect(op.http).toBeUndefined();
    const payload = JSON.stringify({ name: "probe", propertyIds: [org.propertyId] });
    const publicApi = await api.request("/v1/api-keys", {
      method: "POST",
      headers: { authorization: `Bearer ${org.apiKey}`, "content-type": "application/json" },
      body: payload,
    });
    expect(publicApi.status).toBe(404);
    const httpMcp = createMcpApp({ db, config, log, services, path: "/mcp" });
    const mcpCall = (message: unknown) =>
      httpMcp.request("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${org.apiKey}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          host: "localhost:3000",
        },
        body: JSON.stringify(message),
      });
    const listed = (await (
      await mcpCall({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    ).json()) as { result: { tools: { name: string }[] } };
    expect(listed.result.tools.map((tool) => tool.name)).not.toContain("apikey_create");
    const called = (await (
      await mcpCall({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "apikey_create", arguments: { name: "probe" } },
      })
    ).json()) as { error?: unknown; result?: unknown };
    expect(called.error).toMatchObject({ code: -32602 });
    expect(called.result).toBeUndefined();
    const customer = await managedMint(org.orgId, org.apiKey, {
      name: "probe",
      propertyIds: [org.propertyId],
    });
    expect(customer.status).toBe(401);
    await managedKey(org.orgId, org.apiKey, ["read", "write"]);
    const unsigned = await managed.request("/v1/api-keys", {
      method: "POST",
      headers: { authorization: `Bearer ${org.apiKey}`, "content-type": "application/json" },
      body: payload,
    });
    expect(unsigned.status).toBe(401);
    const forged = await managed.request("/v1/api-keys", {
      method: "POST",
      headers: {
        authorization: `Bearer ${org.apiKey}`,
        "content-type": "application/json",
        "x-tangerine-write-assertion": `${assertion(org.orgId, payload).slice(0, -4)}AAAA`,
      },
      body: payload,
    });
    expect(forged.status).toBe(401);
    const keys = await db.select().from(apiKeys).where(eq(apiKeys.orgId, org.orgId));
    expect(keys.map((row) => row.name)).toEqual(["test"]);
  });

  it("refuses a managed mint whose property list or scopes differ from the signed body", async () => {
    const org = await seedOrg(db, { phoneNumber: null });
    const second = await createProperty(db, org.orgId, { name: "Oak Row", address: "2 Oak Row" });
    await managedKey(org.orgId, org.apiKey, ["read", "write"]);
    const signed = { name: "console", scopes: ["read"], propertyIds: [org.propertyId] };
    const widenedList = await managedMint(
      org.orgId,
      org.apiKey,
      { ...signed, propertyIds: [org.propertyId, second.id] },
      signed,
    );
    expect(widenedList.status).toBe(401);
    const droppedList = await managedMint(
      org.orgId,
      org.apiKey,
      { name: "console", scopes: ["read"] },
      signed,
    );
    expect(droppedList.status).toBe(401);
    const widenedScopes = await managedMint(
      org.orgId,
      org.apiKey,
      { ...signed, scopes: ["read", "write", "admin"] },
      signed,
    );
    expect(widenedScopes.status).toBe(401);
    const keys = await db.select().from(apiKeys).where(eq(apiKeys.orgId, org.orgId));
    expect(keys.map((row) => row.name)).toEqual(["test"]);
    expect((await managedMint(org.orgId, org.apiKey, signed)).status).toBe(201);
  });

  it("refuses a property-scoped caller", async () => {
    const org = await seedOrg(db, { phoneNumber: null });
    const op = operationById("apikey.create");
    if (!op) throw new Error("apikey.create is not registered");
    const scoped: Actor = { ...stdioActor(org.orgId), propertyIds: [org.propertyId] };
    await expect(
      runOperation(
        op,
        { name: "nested", "property-ids": [org.propertyId] },
        { db, config, log, services, actor: scoped },
      ),
    ).rejects.toMatchObject({ status: 403 });
    const handlerOnly = { ...op, propertyScope: "handler" as const };
    await expect(
      runOperation(
        handlerOnly,
        { name: "nested", "property-ids": [org.propertyId] },
        { db, config, log, services, actor: scoped },
      ),
    ).rejects.toMatchObject({ status: 403, message: MINT_REFUSAL.message });
    const { key } = await createApiKey(db, org.orgId, "scoped", {
      scopes: ["read", "write", "admin"],
      propertyIds: [org.propertyId],
    });
    await managedKey(org.orgId, key, ["read", "write"]);
    const reply = await managedMint(org.orgId, key, {
      name: "nested",
      propertyIds: [org.propertyId],
    });
    expect(reply.status).toBe(403);
    const keys = await db.select().from(apiKeys).where(eq(apiKeys.orgId, org.orgId));
    expect(keys.map((row) => row.name).sort()).toEqual(["scoped", "test"]);
  });

  it("refuses a foreign id and an unknown id with the same answer on every surface", async () => {
    const org = await seedOrg(db, { phoneNumber: null });
    const other = await seedOrg(db, { phoneNumber: null, name: "Other PM" });
    await managedKey(org.orgId, org.apiKey, ["read", "write"]);
    const answers = [];
    for (const id of [other.propertyId, UNKNOWN]) {
      const list = [org.propertyId, id];
      const viaCli = await cli([
        "apikey",
        "create",
        "--org",
        org.orgId,
        "--name",
        "probe",
        "--property-ids",
        list.join(","),
      ]);
      const viaMcp = await stdioMint(org.orgId, { name: "probe", "property-ids": list });
      const viaManaged = await managedMint(org.orgId, org.apiKey, {
        name: "probe",
        propertyIds: list,
      });
      expect(viaCli.code).not.toBe(0);
      expect(viaCli.stderr).not.toContain(id);
      expect(viaCli.stderr).toContain(REFERENCE_REFUSAL.message);
      expect(JSON.stringify(viaMcp)).not.toContain(id);
      expect(JSON.stringify(viaManaged)).not.toContain(id);
      answers.push({
        cli: { code: viaCli.code, stderr: viaCli.stderr },
        mcp: viaMcp.error,
        managed: viaManaged,
      });
    }
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[0]?.managed).toEqual({ status: 422, body: { error: REFERENCE_REFUSAL } });
    expect(answers[0]?.mcp).toMatchObject({ code: -32602, data: { code: "validation_error" } });
    const keys = await db.select().from(apiKeys).where(eq(apiKeys.orgId, org.orgId));
    expect(keys.map((row) => row.name)).toEqual(["test"]);
  });

  it("refuses an empty list instead of minting an unscoped key", async () => {
    const org = await seedOrg(db, { phoneNumber: null });
    await managedKey(org.orgId, org.apiKey, ["read", "write"]);
    const viaCli = await cli([
      "apikey",
      "create",
      "--org",
      org.orgId,
      "--name",
      "empty",
      "--property-ids",
      "",
    ]);
    expect(viaCli.code).not.toBe(0);
    const viaMcp = await stdioMint(org.orgId, { name: "empty", "property-ids": [] });
    expect(viaMcp.error?.data).toMatchObject({ code: "validation_error" });
    const viaManaged = await managedMint(org.orgId, org.apiKey, { name: "empty", propertyIds: [] });
    expect(viaManaged.status).toBe(422);
    const keys = await db.select().from(apiKeys).where(eq(apiKeys.orgId, org.orgId));
    expect(keys.map((row) => row.name)).toEqual(["test"]);
  });
});

describe("a scoped key whose properties are deleted", () => {
  it("keeps its list, sees none of the remaining properties and never becomes organization-wide", async () => {
    const org = await seedOrg(db, { phoneNumber: null });
    const second = await createProperty(db, org.orgId, { name: "Oak Row", address: "2 Oak Row" });
    const outside = await createProperty(db, org.orgId, { name: "Elm Yard", address: "3 Elm" });
    const created = await cli([
      "apikey",
      "create",
      "--org",
      org.orgId,
      "--name",
      "front-desk",
      "--property-ids",
      `${org.propertyId},${second.id}`,
    ]);
    const minted = JSON.parse(created.stdout) as { apiKeyId: string; apiKey: string };
    const outsideDoc = await api.request("/v1/documents", {
      method: "POST",
      headers: { authorization: `Bearer ${org.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Elm Yard parking",
        kind: "policy",
        content: "Elm Yard parking is assigned.",
        propertyId: outside.id,
      }),
    });
    expect(outsideDoc.status).toBe(201);
    const companyDoc = await api.request("/v1/documents", {
      method: "POST",
      headers: { authorization: `Bearer ${org.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Office hours",
        kind: "policy",
        content: "The office is open nine to five on weekdays.",
        propertyId: null,
      }),
    });
    expect(companyDoc.status).toBe(201);

    const remove = (id: string) =>
      api.request(`/v1/properties/${id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${org.apiKey}` },
      });
    expect((await remove(org.propertyId)).status).toBe(204);
    expect(await storedPropertyIds(minted.apiKeyId)).toEqual([org.propertyId, second.id]);
    const partial = await get(minted.apiKey, "/properties");
    expect((partial.body.items as { id: string }[]).map((p) => p.id)).toEqual([second.id]);

    expect((await remove(second.id)).status).toBe(204);
    expect(await storedPropertyIds(minted.apiKeyId)).toEqual([org.propertyId, second.id]);
    expect(await get(minted.apiKey, "/properties")).toEqual({
      status: 200,
      body: { items: [], nextCursor: null },
    });
    expect((await get(minted.apiKey, `/properties/${outside.id}`)).status).toBe(403);
    const docs = await get(minted.apiKey, "/documents");
    expect(docs.status).toBe(200);
    expect((docs.body.items as { title: string }[]).map((doc) => doc.title)).toEqual([
      "Office hours",
    ]);
    expect((await get(minted.apiKey, "/work-orders")).body.items).toEqual([]);
    expect((await get(minted.apiKey, "/events")).status).toBe(403);
  });
});
