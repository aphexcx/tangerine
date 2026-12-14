import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { CLOCK_START_MS, PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

const UNKNOWN_KEY = "00000000-0000-4000-8000-0000000000aa";
const EXPIRED_AT = "2026-03-01T00:00:00.000Z";
const LIST_FIELDS = [
  "createdAt",
  "expiresAt",
  "id",
  "lastUsedAt",
  "name",
  "orgId",
  "prefix",
  "propertyIds",
  "revokedAt",
  "scopes",
];

type Key = { apiKeyId: string; apiKey: string };
type ListedKey = {
  id: string;
  orgId: string;
  name: string;
  prefix: string;
  scopes: string[];
  propertyIds: string[] | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  revokedAt: string | null;
};

function parse<T>(text: string, label: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`invalid JSON from ${label}`);
  }
}

function check(actual: unknown, expected: unknown, message: string) {
  assert.ok(isDeepStrictEqual(actual, expected), message);
}

export const cliApiKeyLifecycle: Scenario = {
  name: "cli-apikey-lifecycle",
  summary:
    "List API key metadata by organization without exposing credentials, and revoke a key without affecting its tenant's other keys or changing the first revocation time.",
  proves: ["cli.apikey.list", "cli.apikey.revoke"],
  line: { kind: "legacy" },
  async run({ cell, world, observe }) {
    const { orgId, propertyId } = world;
    const cli = async (args: string[], label: string) => {
      const { code, stdout, stderr } = await cell.cliResult(args);
      check([code, stderr], [0, ""], label);
      return stdout;
    };
    const other = parse<{ orgId: string; apiKey: string }>(
      await cli(["org", "create", "--name", "Birch Lane Rentals"], "organization creation failed"),
      "organization creation",
    );
    const mint = async (name: string, ...flags: string[]) =>
      parse<Key>(
        await cli(
          ["apikey", "create", "--org", orgId, "--name", name, "--scopes", "read", ...flags],
          "key issuance failed",
        ),
        "key issuance",
      );
    const scoped = await mint("scoped", "--property-ids", propertyId);
    const expired = await mint("expired", "--expires-at", EXPIRED_AT);
    const issuedKeys = [cell.apiKey, other.apiKey, scoped.apiKey, expired.apiKey];
    assert.ok(
      issuedKeys.every((key) => typeof key === "string" && /^tg_live_[\w-]{32}$/.test(key)),
      "key issuance returned an invalid bearer format",
    );

    const list = async (org: string) => {
      const result = await cell.cliResult(["apikey", "list", "--org", org]);
      check([result.code, result.stderr], [0, ""], "key listing failed");
      const decoded = parse<{ items: ListedKey[] }>(result.stdout, "key listing");
      check(Object.keys(decoded), ["items"], "unexpected key list response shape");
      assert.ok(Array.isArray(decoded.items));
      assert.ok(
        issuedKeys.every((key) => !result.stdout.includes(key)),
        "key listing must not contain a bearer credential",
      );
      for (const row of decoded.items) {
        check(Object.keys(row).sort(), LIST_FIELDS, "unexpected key list item shape");
        assert.equal(row.orgId === org, true, "key listing crossed an organization boundary");
        check(row.revokedAt, null, "inventory contained a revoked key");
        assert.ok(Number.isFinite(Date.parse(row.createdAt)));
      }
      return decoded.items;
    };

    const homeBefore = await list(orgId);
    const foreignBefore = await list(other.orgId);
    const summarize = (rows: ListedKey[]) => rows.map(({ name }) => name).sort();
    check(
      summarize(homeBefore),
      ["bootstrap", "expired", "scoped"],
      "unexpected initial inventory",
    );
    assert.equal(foreignBefore.length, 1);
    assert.equal(foreignBefore[0]?.prefix === other.apiKey.slice(0, 12), true);
    for (const [key, properties, expiry] of [
      [scoped, [propertyId], null],
      [expired, null, EXPIRED_AT],
    ] as const) {
      const row = homeBefore.find(({ id }) => id === key.apiKeyId);
      assert.ok(row, "minted key is missing from inventory");
      assert.equal(row.prefix === key.apiKey.slice(0, 12), true);
      check(
        [row.scopes, row.propertyIds, row.expiresAt, row.lastUsedAt],
        [["read"], properties, expiry, null],
        "unexpected minted key metadata",
      );
    }

    const reject = async (args: string[]) => {
      const { code, stdout, stderr } = await cell.cliResult(["apikey", ...args]);
      assert.equal(stdout === "", true, "a refused key operation must not produce stdout");
      return [code, stderr.trim()];
    };
    const refusals = {
      ambiguous: await reject(["list"]),
      foreign: await reject(["revoke", "--org", orgId, "--id", foreignBefore[0]?.id ?? ""]),
      missing: await reject(["revoke", "--org", orgId, "--id", UNKNOWN_KEY]),
    };
    check(
      refusals,
      {
        ambiguous: [2, "error: more than one organization exists; pass --org <orgId>"],
        foreign: [4, "error: api key not found in this organization"],
        missing: [4, "error: api key not found in this organization"],
      },
      "unexpected key operation refusal",
    );
    const use = async (key: string) => {
      const response = await fetch(`${cell.url}/v1/properties`, {
        headers: { host: PUBLIC_HOST, authorization: `Bearer ${key}` },
      });
      const { error } = parse<{ error?: { code: string; message: string } }>(
        await response.text(),
        "key authentication probe",
      );
      return [response.status, error?.code ?? null, error?.message ?? null];
    };
    const before = await use(scoped.apiKey);
    const expiredUse = await use(expired.apiKey);
    check(before, [200, null, null], "scoped key was not usable before revocation");
    check(
      expiredUse,
      [401, "unauthorized", "API key expired"],
      "expired key did not get the expected refusal",
    );

    const revokedAt = () =>
      cell.query<{ revoked_at: number | null }>(
        "select revoked_at from api_keys where id = ?",
        scoped.apiKeyId,
      )[0]?.revoked_at;
    const revoke = async (env?: Record<string, string>) => {
      const { code, stdout, stderr } = await cell.cliResult(
        ["apikey", "revoke", "--org", orgId, "--id", scoped.apiKeyId],
        undefined,
        env,
      );
      check([code, stderr], [0, ""], "key revocation failed");
      const result = parse<{ apiKeyId: string; revoked: boolean }>(stdout, "key revocation");
      check(
        Object.keys(result).sort(),
        ["apiKeyId", "revoked"],
        "unexpected revocation response shape",
      );
      assert.equal(result.apiKeyId === scoped.apiKeyId, true);
      check(result.revoked, true, "revocation did not acknowledge the key");
    };
    check(revokedAt(), null, "key was already revoked");
    await revoke();
    const first = revokedAt();
    assert.ok(
      typeof first === "number" && first >= CLOCK_START_MS && first < CLOCK_START_MS + 60_000,
      "initial revocation timestamp is outside the first invocation's clock window",
    );
    await revoke({ FAKETIME: "@2026-03-04 16:00:00" });
    check(revokedAt(), first, "repeat revocation changed the initial timestamp");

    const homeAfter = await list(orgId);
    const foreignAfter = await list(other.orgId);
    check(summarize(homeAfter), ["bootstrap", "expired"], "unexpected post-revocation inventory");
    assert.deepEqual(
      foreignAfter.map((row) => row.id === foreignBefore[0]?.id),
      [true],
    );
    const after = await use(scoped.apiKey);
    const bootstrapUse = await use(cell.apiKey);
    const foreignUse = await use(other.apiKey);
    check(
      after,
      [401, "unauthorized", "missing or invalid API key"],
      "revoked key did not get the expected refusal",
    );
    check(bootstrapUse, [200, null, null], "bootstrap key stopped working");
    check(foreignUse, [200, null, null], "foreign key stopped working");

    observe("apiKeyLifecycle", {
      homeBefore: summarize(homeBefore),
      homeAfter: summarize(homeAfter),
      foreignCount: foreignAfter.length,
      refusals,
      before,
      after,
      expiredUse,
      bootstrapUse,
      foreignUse,
    });
  },
};
