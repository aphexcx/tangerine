import { randomBytes } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallStore } from "../../src/calls/store.js";
import { main } from "../../src/cli.js";
import { loadConfig } from "../../src/config.js";
import { auditLog, pmsConnections, pmsCredentials } from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import {
  connect,
  disconnect,
  liveConnectionId,
  rotateCredential,
} from "../../src/integrations/pms/connections.js";
import { openCredential, parseCredentialKeys } from "../../src/integrations/pms/credentials.js";
import { ConnectorError, type PmsConnector } from "../../src/integrations/pms/types.js";
import { createMetrics } from "../../src/metrics.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());

const keyA = randomBytes(32).toString("base64");
const keyB = randomBytes(32).toString("base64");
const KEYS_A = `a:${keyA}`;

const SECRET = "sk_synthetic_never_echoed_0123456789";
const GOOD = { accessKey: "AK_TEST_1234", secret: SECRET };
const ROTATED = { accessKey: "AK_TEST_9876", secret: `${SECRET}_rotated` };

type Credential = { accessKey: string; secret: string };
const verify = vi.fn<(credential: Credential) => Promise<void>>();

const fakeConnector: PmsConnector<Credential> = {
  kind: "fakepms",
  mappingVersion: 1,
  capabilities: { mirror: {}, write: {} },
  parseCredential(input) {
    const value = input as Partial<Credential> | null;
    if (typeof value?.accessKey !== "string" || typeof value.secret !== "string") {
      throw new Error(`bad credential ${JSON.stringify(input)}`);
    }
    return { accessKey: value.accessKey, secret: value.secret };
  },
  credentialHint: (c) => c.accessKey.slice(-4),
  parseAccountRef(input) {
    if (!/^[a-z0-9-]+$/.test(input)) throw new Error("bad account");
    return input;
  },
  verify: (ctx) => verify(ctx.credential),
  pull: async function* () {},
};
const registry = new Map<string, PmsConnector>([[fakeConnector.kind, fakeConnector]]);

function depsWith(keys: string): Deps {
  return {
    config: loadConfig({
      NODE_ENV: "test",
      PUBLIC_BASE_URL: "http://localhost:3000",
      TANGERINE_DB_PATH: TEST_DATABASE_PATH,
      ANTHROPIC_API_KEY: "test-key",
      TELEPHONY_PROVIDER: "twilio",
      TWILIO_ACCOUNT_SID: "ACtest",
      TWILIO_AUTH_TOKEN: "test-token",
      PMS_CREDENTIAL_KEYS: keys,
    }),
    log: pino({ level: "silent" }),
    db,
    metrics: createMetrics(),
    telemetry: null,
    anthropic: new Anthropic({ apiKey: "test-key" }),
    twilio: null,
    callStore: new CallStore(db),
    voiceAgentFactory: {
      create: () => {
        throw new Error("not used");
      },
    },
    triage: {
      run: () => {
        throw new Error("not used");
      },
    },
    pmsRegistry: registry,
  };
}

const app = createApp(depsWith(KEYS_A));

type Json = Record<string, unknown>;

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a row");
  return value;
}

async function call(
  key: string,
  method: string,
  path: string,
  body?: unknown,
  target = app,
): Promise<{ status: number; json: Json; text: string }> {
  const init: RequestInit = { method, headers: { authorization: `Bearer ${key}` } };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { ...init.headers, "content-type": "application/json" };
  }
  const res = await target.request(path, init);
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as Json) : {}, text };
}

const connectBody = (credentials: unknown = GOOD) => ({
  kind: "fakepms",
  accountRef: "maple-pm",
  credentials,
});

beforeEach(async () => {
  await truncateAll(db);
  verify.mockReset();
  verify.mockResolvedValue(undefined);
});

describe("PMS connection API", () => {
  it("selects the organization's sole live connection, including a rejected credential but not disconnected history", async () => {
    const a = await seedOrg(db);
    const b = await seedOrg(db, { phoneNumber: "+15550001001", name: "Other" });
    const deps = {
      db,
      log: pino({ level: "silent" }),
      registry,
      keyring: parseCredentialKeys(KEYS_A),
    };
    const create = (orgId: string) =>
      connect(deps, orgId, { kind: "fakepms", accountRef: "maple-pm", credential: GOOD });
    const other = await create(b.orgId);
    const old = await create(a.orgId);
    await disconnect(db, a.orgId, old.id);
    await expect(liveConnectionId(db, a.orgId)).rejects.toMatchObject({ code: "not_found" });
    const current = await create(a.orgId);
    await expect(liveConnectionId(db, a.orgId)).resolves.toBe(current.id);
    await expect(liveConnectionId(db, b.orgId)).resolves.toBe(other.id);
    await expect(create(a.orgId)).rejects.toMatchObject({ code: "conflict" });
    await db
      .update(pmsConnections)
      .set({ status: "auth_failed" })
      .where(eq(pmsConnections.id, current.id));
    await expect(liveConnectionId(db, a.orgId)).resolves.toBe(current.id);
    await expect(create(a.orgId)).rejects.toMatchObject({ code: "conflict" });
  });
  it("returns a bounded current connection with safe health categories and tenant isolation", async () => {
    const a = await seedOrg(db);
    const b = await seedOrg(db, { phoneNumber: null });
    expect((await call(a.apiKey, "GET", "/v1/pms/current")).json).toEqual({ connection: null });
    const id = (await call(a.apiKey, "POST", "/v1/pms/connections", connectBody())).json
      .id as string;
    const read = () => call(a.apiKey, "GET", "/v1/pms/current");
    expect((await read()).json).toEqual({
      connection: { id, kind: "fakepms", status: "active", lastSyncedAt: null, error: null },
    });
    expect((await call(b.apiKey, "GET", "/v1/pms/current")).json).toEqual({ connection: null });
    await db.update(pmsConnections).set({ lastError: SECRET }).where(eq(pmsConnections.id, id));
    const failed = await read();
    expect(failed.json.connection).toMatchObject({ error: "sync_failed" });
    expect(failed.text).not.toContain(SECRET);
    await db.update(pmsConnections).set({ status: "auth_failed" }).where(eq(pmsConnections.id, id));
    expect((await read()).json.connection).toMatchObject({ error: "authentication" });
    await db.update(pmsConnections).set({ status: "paused" }).where(eq(pmsConnections.id, id));
    expect((await read()).json.connection).toMatchObject({ error: "paused" });
    await call(a.apiKey, "DELETE", `/v1/pms/connections/${id}`);
    expect((await read()).json).toEqual({ connection: null });
  });

  it("commits disconnect and removes its credential through the operation transaction", async () => {
    const a = await seedOrg(db);
    const id = (await call(a.apiKey, "POST", "/v1/pms/connections", connectBody())).json
      .id as string;

    expect((await call(a.apiKey, "DELETE", `/v1/pms/connections/${id}`)).status).toBe(204);
    expect(await db.select().from(pmsCredentials)).toHaveLength(0);
    expect((await db.select().from(pmsConnections))[0]?.status).toBe("disconnected");
  });

  it("rolls back the credential deletion when the disconnect savepoint fails", async () => {
    const a = await seedOrg(db);
    const id = (await call(a.apiKey, "POST", "/v1/pms/connections", connectBody())).json
      .id as string;
    sqlite.exec(`create trigger reject_disconnect before update of status on pms_connections
      when new.status = 'disconnected' begin select raise(abort, 'disconnect rejected'); end`);
    try {
      expect((await call(a.apiKey, "DELETE", `/v1/pms/connections/${id}`)).status).toBe(500);
      expect(await db.select().from(pmsCredentials)).toHaveLength(1);
      expect((await db.select().from(pmsConnections))[0]?.status).toBe("active");
    } finally {
      sqlite.exec("drop trigger reject_disconnect");
    }
  });

  it("connects, seals the credential, never returns it, and schedules a full pass", async () => {
    const a = await seedOrg(db);
    const res = await call(a.apiKey, "POST", "/v1/pms/connections", connectBody());
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({
      kind: "fakepms",
      accountRef: "maple-pm",
      status: "active",
      credentialHint: "1234",
      syncFullRequested: true,
      lastError: null,
    });
    expect(res.text).not.toContain(SECRET);
    expect(verify).toHaveBeenCalledWith(GOOD);

    const [row] = await db.select().from(pmsCredentials);
    expect(row?.sealed).not.toContain(SECRET);
    expect(row?.keyId).toBe("a");
    const keyring = parseCredentialKeys(KEYS_A);
    expect(
      openCredential(keyring, { orgId: a.orgId, connectionId: res.json.id as string }, must(row)),
    ).toEqual(GOOD);

    const list = await call(a.apiKey, "GET", "/v1/pms/connections");
    expect(list.json.items).toEqual([expect.objectContaining({ id: res.json.id })]);
    expect(list.text).not.toContain(SECRET);
  });

  it("rejects bad input without echoing the credential, and keeps one live connection per org", async () => {
    const a = await seedOrg(db);
    const kind = await call(a.apiKey, "POST", "/v1/pms/connections", {
      ...connectBody(),
      kind: "nope",
    });
    expect(kind.status).toBe(422);

    const account = await call(a.apiKey, "POST", "/v1/pms/connections", {
      ...connectBody(),
      accountRef: "Not A Subdomain",
    });
    expect(account.status).toBe(422);

    const shape = await call(
      a.apiKey,
      "POST",
      "/v1/pms/connections",
      connectBody({ secret: SECRET }),
    );
    expect(shape.status).toBe(422);
    expect(shape.text).not.toContain(SECRET);

    verify.mockRejectedValueOnce(new ConnectorError("auth", `401 for ${SECRET}`));
    const rejected = await call(a.apiKey, "POST", "/v1/pms/connections", connectBody());
    expect(rejected.status).toBe(422);
    expect(rejected.json).toMatchObject({ error: { code: "credential_rejected" } });
    expect(rejected.text).not.toContain(SECRET);

    verify.mockRejectedValueOnce(new ConnectorError("unavailable", "socket hang up"));
    const down = await call(a.apiKey, "POST", "/v1/pms/connections", connectBody());
    expect(down.status).toBe(503);
    expect(await db.select().from(pmsConnections)).toHaveLength(0);

    expect((await call(a.apiKey, "POST", "/v1/pms/connections", connectBody())).status).toBe(201);
    const second = await call(a.apiKey, "POST", "/v1/pms/connections", connectBody());
    expect(second.status).toBe(409);
  });

  it("keeps the credential out of every log line, even when the vendor echoes it", async () => {
    const lines: string[] = [];
    const logged = createApp({
      ...depsWith(KEYS_A),
      log: pino({ level: "trace" }, { write: (line: string) => lines.push(line) }),
    });
    const a = await seedOrg(db);
    verify.mockRejectedValueOnce(new ConnectorError("auth", `401 for ${SECRET}`));
    const rejected = await call(a.apiKey, "POST", "/v1/pms/connections", connectBody(), logged);
    expect(rejected.status).toBe(422);
    const created = await call(a.apiKey, "POST", "/v1/pms/connections", connectBody(), logged);
    expect(created.status).toBe(201);
    const rotated = await call(
      a.apiKey,
      "POST",
      `/v1/pms/connections/${created.json.id as string}/credentials`,
      { credentials: ROTATED },
      logged,
    );
    expect(rotated.status).toBe(200);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain(SECRET);
  });

  it("refuses to connect when no sealing key is configured", async () => {
    const a = await seedOrg(db);
    const res = await call(
      a.apiKey,
      "POST",
      "/v1/pms/connections",
      connectBody(),
      createApp(depsWith("")),
    );
    expect(res.status).toBe(503);
    expect(res.json).toMatchObject({ error: { code: "not_configured" } });
    expect(verify).not.toHaveBeenCalled();
  });

  it("refreshes on demand, but not a connection whose credential was rejected", async () => {
    const a = await seedOrg(db);
    const created = await call(a.apiKey, "POST", "/v1/pms/connections", connectBody());
    const id = created.json.id as string;
    await db
      .update(pmsConnections)
      .set({ syncNextAt: new Date(Date.now() + 3_600_000), syncFullRequested: false })
      .where(eq(pmsConnections.id, id));

    const quick = await call(a.apiKey, "POST", `/v1/pms/connections/${id}/sync`);
    expect(quick.status).toBe(202);
    expect(new Date(quick.json.syncNextAt as string).getTime()).toBeLessThanOrEqual(
      Date.now() + 1000,
    );
    expect(quick.json.syncFullRequested).toBe(false);

    const full = await call(a.apiKey, "POST", `/v1/pms/connections/${id}/sync`, { full: true });
    expect(full.json.syncFullRequested).toBe(true);

    await db.update(pmsConnections).set({ status: "auth_failed" }).where(eq(pmsConnections.id, id));
    const blocked = await call(a.apiKey, "POST", `/v1/pms/connections/${id}/sync`);
    expect(blocked.status).toBe(409);
  });

  it("replays a confirmed sync with an unresolved audit without invoking it twice", async () => {
    const a = await seedOrg(db);
    const created = await call(a.apiKey, "POST", "/v1/pms/connections", connectBody());
    const id = created.json.id as string;
    const attempt = () =>
      app.request(`/v1/pms/connections/${id}/sync`, {
        method: "POST",
        headers: { authorization: `Bearer ${a.apiKey}`, "idempotency-key": "audit-replay" },
      });
    sqlite.exec(
      "CREATE TRIGGER reject_sync_audit BEFORE UPDATE ON audit_log WHEN new.operation_id = 'pms.sync' AND new.outcome = 'ok' BEGIN SELECT RAISE(ABORT, 'test audit failure'); END",
    );
    try {
      const first = await attempt();
      expect(first.status).toBe(202);
      const body: unknown = await first.json();
      const future = new Date(Date.now() + 3_600_000);
      await db.update(pmsConnections).set({ syncNextAt: future }).where(eq(pmsConnections.id, id));
      const replay = await attempt();
      expect(replay.status).toBe(202);
      expect(await replay.json()).toEqual(body);
      expect(
        (await db.query.pmsConnections.findFirst({ where: eq(pmsConnections.id, id) }))?.syncNextAt,
      ).toEqual(future);
      const rows = await db.select().from(auditLog).where(eq(auditLog.operationId, "pms.sync"));
      expect(rows).toEqual([
        expect.objectContaining({
          orgId: a.orgId,
          outcome: "pending",
          idempotencyKey: "audit-replay",
        }),
      ]);
    } finally {
      sqlite.exec("DROP TRIGGER reject_sync_audit");
    }
  });

  it("preserves confirmed sync success when writing the replay cache fails", async () => {
    const a = await seedOrg(db);
    const created = await call(a.apiKey, "POST", "/v1/pms/connections", connectBody());
    const id = created.json.id as string;
    const future = new Date(Date.now() + 3_600_000);
    await db.update(pmsConnections).set({ syncNextAt: future }).where(eq(pmsConnections.id, id));
    sqlite.exec(
      "CREATE TRIGGER reject_sync_replay BEFORE INSERT ON idempotency_keys WHEN new.operation_id = 'pms.sync' BEGIN SELECT RAISE(ABORT, 'test replay cache failure'); END",
    );
    try {
      const reply = await app.request(`/v1/pms/connections/${id}/sync`, {
        method: "POST",
        headers: { authorization: `Bearer ${a.apiKey}`, "idempotency-key": "audit-replay" },
      });
      expect(reply.status).toBe(202);
      expect(
        (await db.query.pmsConnections.findFirst({ where: eq(pmsConnections.id, id) }))?.syncNextAt,
      ).not.toEqual(future);
      const rows = await db.select().from(auditLog).where(eq(auditLog.operationId, "pms.sync"));
      expect(rows).toEqual([
        expect.objectContaining({ orgId: a.orgId, outcome: "ok", statusCode: 202 }),
      ]);
    } finally {
      sqlite.exec("DROP TRIGGER reject_sync_replay");
    }
  });

  it("rotates the credential only after the new one verifies, and reactivates the connection", async () => {
    const a = await seedOrg(db);
    const id = (await call(a.apiKey, "POST", "/v1/pms/connections", connectBody())).json
      .id as string;
    await db
      .update(pmsConnections)
      .set({ status: "auth_failed", lastError: "rejected", syncAttempts: 3 })
      .where(eq(pmsConnections.id, id));

    verify.mockRejectedValueOnce(new ConnectorError("auth", "401"));
    const refused = await call(a.apiKey, "POST", `/v1/pms/connections/${id}/credentials`, {
      credentials: ROTATED,
    });
    expect(refused.status).toBe(422);
    expect((await db.select().from(pmsCredentials))[0]?.hint).toBe("1234");

    const rotated = await call(a.apiKey, "POST", `/v1/pms/connections/${id}/credentials`, {
      credentials: ROTATED,
    });
    expect(rotated.status).toBe(200);
    expect(rotated.json).toMatchObject({
      status: "active",
      credentialHint: "9876",
      lastError: null,
    });
    const rows = await db.select().from(pmsCredentials);
    expect(rows).toHaveLength(1);
    expect(
      openCredential(
        parseCredentialKeys(KEYS_A),
        { orgId: a.orgId, connectionId: id },
        must(rows[0]),
      ),
    ).toEqual(ROTATED);
  });

  it("describes a credential rotation on a dry run without verifying or replacing anything", async () => {
    const a = await seedOrg(db);
    const id = (await call(a.apiKey, "POST", "/v1/pms/connections", connectBody())).json
      .id as string;
    verify.mockClear();
    const planned = await call(
      a.apiKey,
      "POST",
      `/v1/pms/connections/${id}/credentials?dry_run=true`,
      { credentials: ROTATED },
    );
    expect(planned.status).toBe(200);
    expect(planned.json).toEqual({
      dryRun: true,
      operation: "pms.rotate",
      plan: { connectionId: id, effect: "verify the new credential, then replace the old one" },
    });
    expect(verify).not.toHaveBeenCalled();
    expect((await db.select().from(pmsCredentials))[0]?.hint).toBe("1234");
  });

  it("rejects rotation if the connection is disconnected during vendor verification", async () => {
    const a = await seedOrg(db);
    const id = (await call(a.apiKey, "POST", "/v1/pms/connections", connectBody())).json
      .id as string;
    verify.mockImplementationOnce(async () => {
      expect((await call(a.apiKey, "DELETE", `/v1/pms/connections/${id}`)).status).toBe(204);
    });

    const rotated = await call(a.apiKey, "POST", `/v1/pms/connections/${id}/credentials`, {
      credentials: ROTATED,
    });
    expect(rotated.status).toBe(409);
    expect(await db.select().from(pmsCredentials)).toHaveLength(0);
    expect((await call(a.apiKey, "GET", `/v1/pms/connections/${id}`)).json).toMatchObject({
      status: "disconnected",
      credentialHint: null,
    });
  });

  it("returns connection views that never carry the credential", async () => {
    const a = await seedOrg(db);
    const deps = {
      db,
      log: pino({ level: "silent" }),
      registry,
      keyring: parseCredentialKeys(KEYS_A),
    };
    const created = await connect(deps, a.orgId, {
      kind: "fakepms",
      accountRef: "maple-pm",
      credential: GOOD,
    });
    const rotated = await rotateCredential(deps, a.orgId, created.id, ROTATED);
    for (const view of [created, rotated]) {
      expect(JSON.stringify(view)).not.toContain(SECRET);
    }
  });

  it("relays no vendor text when verification fails", async () => {
    const a = await seedOrg(db);
    verify.mockRejectedValueOnce(new Error(`vendor answered with ${SECRET}`));
    const failed = await call(a.apiKey, "POST", "/v1/pms/connections", connectBody());
    expect(failed.status).toBe(503);
    expect(failed.text).not.toContain(SECRET);
    expect(failed.json).toMatchObject({
      error: { message: "could not verify the credential with fakepms (error); try again later" },
    });
  });

  it("keeps the old credential when replacing it fails partway", async () => {
    const a = await seedOrg(db);
    const id = (await call(a.apiKey, "POST", "/v1/pms/connections", connectBody())).json
      .id as string;
    const hint = vi.spyOn(fakeConnector, "credentialHint").mockImplementationOnce(() => {
      throw new Error("hint failed");
    });
    try {
      const failed = await call(a.apiKey, "POST", `/v1/pms/connections/${id}/credentials`, {
        credentials: ROTATED,
      });
      expect(failed.status).toBe(500);
    } finally {
      hint.mockRestore();
    }
    const rows = await db.select().from(pmsCredentials);
    expect(rows).toHaveLength(1);
    expect(
      openCredential(
        parseCredentialKeys(KEYS_A),
        { orgId: a.orgId, connectionId: id },
        must(rows[0]),
      ),
    ).toEqual(GOOD);
  });

  it("disconnects by deleting the credential, scopes every route to the org, and allows a reconnect", async () => {
    const a = await seedOrg(db);
    const b = await seedOrg(db, { phoneNumber: "+15550001001", name: "Other" });
    const id = (await call(a.apiKey, "POST", "/v1/pms/connections", connectBody())).json
      .id as string;

    expect((await call(b.apiKey, "GET", `/v1/pms/connections/${id}`)).status).toBe(404);
    expect((await call(b.apiKey, "POST", `/v1/pms/connections/${id}/sync`)).status).toBe(404);
    expect((await call(b.apiKey, "DELETE", `/v1/pms/connections/${id}`)).status).toBe(404);
    expect((await call(b.apiKey, "GET", "/v1/pms/connections")).json.items).toEqual([]);

    expect((await call(a.apiKey, "DELETE", `/v1/pms/connections/${id}`)).status).toBe(204);
    expect(await db.select().from(pmsCredentials)).toHaveLength(0);
    const gone = await call(a.apiKey, "GET", `/v1/pms/connections/${id}`);
    expect(gone.json).toMatchObject({ status: "disconnected", credentialHint: null });
    expect((await call(a.apiKey, "DELETE", `/v1/pms/connections/${id}`)).status).toBe(204);
    expect((await call(a.apiKey, "POST", `/v1/pms/connections/${id}/sync`)).status).toBe(409);

    expect((await call(a.apiKey, "POST", "/v1/pms/connections", connectBody())).status).toBe(201);
  });

  it("lists every connection newest first, disconnected ones included", async () => {
    const a = await seedOrg(db);
    const first = (await call(a.apiKey, "POST", "/v1/pms/connections", connectBody())).json
      .id as string;
    expect((await call(a.apiKey, "DELETE", `/v1/pms/connections/${first}`)).status).toBe(204);
    await db
      .update(pmsConnections)
      .set({ createdAt: new Date(Date.now() - 60_000) })
      .where(eq(pmsConnections.id, first));
    const second = (await call(a.apiKey, "POST", "/v1/pms/connections", connectBody())).json
      .id as string;

    const list = await call(a.apiKey, "GET", "/v1/pms/connections");
    const items = list.json.items as { id: string; status: string }[];
    expect(items.map((item) => [item.id, item.status])).toEqual([
      [second, "active"],
      [first, "disconnected"],
    ]);
  });
});

describe("organization API", () => {
  it("persists disclosure settings per organization and rejects blank overrides", async () => {
    const a = await seedOrg(db);
    const b = await seedOrg(db, { phoneNumber: "+15550001001" });
    expect((await call(a.apiKey, "GET", "/v1/organization")).json).toMatchObject({
      recordingDisclosureEnabled: true,
      recordingDisclosureText: null,
    });
    expect(
      (
        await call(a.apiKey, "PATCH", "/v1/organization", {
          recordingDisclosureText: "  Calls are recorded.  ",
        })
      ).json,
    ).toMatchObject({
      recordingDisclosureEnabled: true,
      recordingDisclosureText: "Calls are recorded.",
    });
    expect(
      (
        await call(a.apiKey, "PATCH", "/v1/organization", {
          recordingDisclosureText: "   ",
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call(a.apiKey, "PATCH", "/v1/organization", {
          recordingDisclosureEnabled: false,
        })
      ).json,
    ).toMatchObject({
      recordingDisclosureEnabled: false,
      recordingDisclosureText: "Calls are recorded.",
    });
    expect(
      (
        await call(a.apiKey, "PATCH", "/v1/organization", {
          recordingDisclosureEnabled: true,
          recordingDisclosureText: null,
        })
      ).json,
    ).toMatchObject({ recordingDisclosureEnabled: true, recordingDisclosureText: null });
    expect((await call(b.apiKey, "GET", "/v1/organization")).json).toMatchObject({
      recordingDisclosureEnabled: true,
      recordingDisclosureText: null,
    });
  });

  it("reads callerRecognition, off by default, and sets it for the key's own org only", async () => {
    const a = await seedOrg(db);
    const b = await seedOrg(db, { phoneNumber: "+15550001001", name: "Other" });
    expect((await call(a.apiKey, "GET", "/v1/organization")).json).toMatchObject({
      id: a.orgId,
      callerRecognition: "off",
    });
    const set = await call(a.apiKey, "PATCH", "/v1/organization", {
      callerRecognition: "greet_first_name",
    });
    expect(set.json.callerRecognition).toBe("greet_first_name");
    expect((await call(b.apiKey, "GET", "/v1/organization")).json.callerRecognition).toBe("off");
    expect(
      (await call(a.apiKey, "PATCH", "/v1/organization", { callerRecognition: "on" })).status,
    ).toBe(422);
    expect((await call(a.apiKey, "PATCH", "/v1/organization", { name: "Renamed" })).status).toBe(
      422,
    );
  });
});

describe("pms CLI", () => {
  const ENV = {
    NODE_ENV: "test",
    TANGERINE_DB_PATH: TEST_DATABASE_PATH,
    PMS_CREDENTIAL_KEYS: KEYS_A,
  };
  beforeEach(() => {
    for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
  });
  afterEach(() => vi.unstubAllEnvs());

  async function run(argv: string[], stdin = "") {
    const out: string[] = [];
    const err: string[] = [];
    const capture = (sink: string[]) =>
      ((chunk: string | Uint8Array) => {
        sink.push(String(chunk));
        return true;
      }) as typeof process.stdout.write;
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capture(out));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(capture(err));
    try {
      const code = await main(argv, { registry, readStdin: async () => stdin });
      return { code, stdout: out.join(""), stderr: err.join("") };
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  }

  it("connects from stdin, reports status, refreshes and disconnects without printing the secret", async () => {
    const a = await seedOrg(db);
    const connectArgs = [
      "pms",
      "connect",
      "--org",
      a.orgId,
      "--kind",
      "fakepms",
      "--account",
      "maple-pm",
    ];

    const empty = await run(connectArgs);
    expect(empty.code).toBe(2);

    const connected = await run(connectArgs, JSON.stringify(GOOD));
    expect(connected.code).toBe(0);
    expect(JSON.parse(connected.stdout)).toMatchObject({
      status: "active",
      credentialHint: "1234",
    });

    const again = await run(connectArgs, JSON.stringify(GOOD));
    expect(again.code).toBe(2);
    expect(again.stderr).toContain("already has a live PMS connection");

    const status = await run(["pms", "status", "--org", a.orgId]);
    expect(JSON.parse(status.stdout)).toMatchObject({ kind: "fakepms", accountRef: "maple-pm" });

    const sync = await run(["pms", "sync", "--org", a.orgId, "--full", "true"]);
    expect(JSON.parse(sync.stdout)).toMatchObject({ syncFullRequested: true });

    const rotated = await run(["pms", "rotate", "--org", a.orgId], JSON.stringify(ROTATED));
    expect(JSON.parse(rotated.stdout)).toMatchObject({ credentialHint: "9876" });

    const disconnected = await run(["pms", "disconnect", "--org", a.orgId, "--yes"]);
    expect(JSON.parse(disconnected.stdout)).toMatchObject({ status: "disconnected" });
    expect((await run(["pms", "status", "--org", a.orgId])).code).toBe(2);

    for (const output of [connected, again, status, sync, rotated, disconnected]) {
      expect(output.stdout + output.stderr).not.toContain(SECRET);
    }
  });

  it("refuses a credential on argv, since flags are strict", async () => {
    const a = await seedOrg(db);
    const res = await run(
      [
        "pms",
        "connect",
        "--org",
        a.orgId,
        "--kind",
        "fakepms",
        "--account",
        "maple-pm",
        "--secret",
        SECRET,
      ],
      JSON.stringify(GOOD),
    );
    expect(res.code).toBe(2);
    expect(await db.select().from(pmsConnections)).toHaveLength(0);
  });

  it("reseals credentials under a new first key, after which the old key can be dropped", async () => {
    const a = await seedOrg(db);
    await run(
      ["pms", "connect", "--org", a.orgId, "--kind", "fakepms", "--account", "maple-pm"],
      JSON.stringify(GOOD),
    );
    vi.stubEnv("PMS_CREDENTIAL_KEYS", `b:${keyB},a:${keyA}`);
    const resealed = await run(["pms", "reseal"]);
    expect(JSON.parse(resealed.stdout)).toEqual({ resealed: 1 });
    expect(JSON.parse((await run(["pms", "reseal"])).stdout)).toEqual({ resealed: 0 });

    const [row] = await db.select().from(pmsCredentials);
    expect(row?.keyId).toBe("b");
    const onlyB = parseCredentialKeys(`b:${keyB}`);
    expect(
      openCredential(onlyB, { orgId: a.orgId, connectionId: must(row).connectionId }, must(row)),
    ).toEqual(GOOD);
  });

  it.each([
    [["pms", "reseal"]],
    [["pms", "connect", "--org", "org_x", "--kind", "fakepms", "--account", "maple-pm"]],
    [["call", "list"]],
    [["migrate", "status"]],
    [["version"]],
    [["doctor"]],
    [["mcp"]],
  ])(
    "reports a malformed keyring on %j with the fixed diagnostic and no key material",
    async (argv) => {
      if (argv[0] === "doctor") {
        vi.stubEnv("PUBLIC_BASE_URL", "https://example.test");
        vi.stubEnv("TANGERINE_LLM_PROVIDER", "anthropic");
        vi.stubEnv("ANTHROPIC_API_KEY", "test");
        vi.stubEnv("TELEPHONY_PROVIDER", "twilio");
        vi.stubEnv("TWILIO_ACCOUNT_SID", "ACtest");
        vi.stubEnv("TWILIO_AUTH_TOKEN", "test");
      }
      const a = await seedOrg(db);
      for (const value of [`b:${keyB}!`, `b:${keyB},a:${keyA},`, ",,,"]) {
        vi.stubEnv("PMS_CREDENTIAL_KEYS", value);
        const res = await run(
          argv.map((word) => (word === "org_x" ? a.orgId : word)),
          JSON.stringify(GOOD),
        );
        expect(res.code).toBe(1);
        expect(res.stdout).toBe("");
        expect(res.stderr).toBe(
          "error: Invalid configuration: PMS_CREDENTIAL_KEYS: PMS_CREDENTIAL_KEYS must be comma-separated id:base64 pairs of 32-byte keys\n",
        );
      }
    },
  );

  it("sets the caller recognition mode", async () => {
    const a = await seedOrg(db);
    const res = await run([
      "org",
      "set-caller-recognition",
      "--org",
      a.orgId,
      "--mode",
      "greet_first_name",
    ]);
    expect(JSON.parse(res.stdout)).toEqual({
      orgId: a.orgId,
      callerRecognition: "greet_first_name",
    });
    expect(
      (await run(["org", "set-caller-recognition", "--org", a.orgId, "--mode", "yes"])).code,
    ).toBe(2);
  });

  it("updates disclosure through registry CLI flags", async () => {
    const a = await seedOrg(db);
    const off = await run([
      "org",
      "update",
      "--org",
      a.orgId,
      "--recordingDisclosureEnabled",
      "false",
    ]);
    expect(off.code).toBe(0);
    expect(JSON.parse(off.stdout)).toMatchObject({
      recordingDisclosureEnabled: false,
      recordingDisclosureText: null,
    });
    const on = await run([
      "org",
      "update",
      "--org",
      a.orgId,
      "--recordingDisclosureEnabled",
      "true",
      "--recordingDisclosureText",
      "Recorded.",
    ]);
    expect(on.code).toBe(0);
    expect(JSON.parse(on.stdout)).toMatchObject({
      recordingDisclosureEnabled: true,
      recordingDisclosureText: "Recorded.",
    });
    const shown = await run(["org", "show", "--org", a.orgId]);
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({
      recordingDisclosureEnabled: true,
      recordingDisclosureText: "Recorded.",
    });
    expect(
      (await run(["org", "update", "--org", a.orgId, "--recordingDisclosureText", " "])).code,
    ).toBe(2);
  });
});
