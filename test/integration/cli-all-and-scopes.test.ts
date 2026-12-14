import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli.js";
import { listApiKeys } from "../../src/storage/api-keys.js";
import { createProperty } from "../../src/storage/properties.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

process.env.TANGERINE_DB_PATH = TEST_DATABASE_PATH;
process.env.NODE_ENV = "test";

const { db, sqlite } = testDb();

async function run(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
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

beforeEach(async () => {
  await truncateAll(db);
});

describe("--all", () => {
  it("follows nextCursor to the end", async () => {
    const org = await seedOrg(db, { phoneNumber: null });
    for (const name of ["One", "Two", "Three"]) {
      await createProperty(db, org.orgId, { name, address: "1 St" });
    }
    const result = await run(["property", "list", "--limit", "2", "--all", "--org", org.orgId]);
    expect(result.code, result.stderr).toBe(0);
    const body = JSON.parse(result.stdout) as { items: { name: string }[]; nextCursor: null };
    expect(body.items.map((item) => item.name).sort()).toEqual([
      "Maple Court",
      "One",
      "Three",
      "Two",
    ]);
    expect(body.items).toHaveLength(4);
    expect(body.nextCursor).toBeNull();
  });
});

describe("apikey create --scopes", () => {
  it("mints an admin key, which the pipeline parses twice", async () => {
    const { orgId } = await seedOrg(db);
    const result = await run([
      "apikey",
      "create",
      "--org",
      orgId,
      "--name",
      "operator",
      "--scopes",
      "read,write,admin",
    ]);
    expect(result.code, result.stderr).toBe(0);
    const minted = JSON.parse(result.stdout) as { apiKeyId: string; scopes: string[] };
    expect(minted.scopes).toEqual(["read", "write", "admin"]);
    const keys = await listApiKeys(db, orgId);
    expect(keys.find((key) => key.id === minted.apiKeyId)?.scopes).toEqual([
      "read",
      "write",
      "admin",
    ]);
  });

  it("creates an expiring key, lists it without the secret, then revokes it", async () => {
    const { orgId } = await seedOrg(db);
    const created = await run([
      "apikey",
      "create",
      "--org",
      orgId,
      "--name",
      "temporary",
      "--scopes",
      "read",
      "--expires-at",
      "2099-01-01T00:00:00.000Z",
    ]);
    expect(created.code, created.stderr).toBe(0);
    const minted = JSON.parse(created.stdout) as { apiKey: string; apiKeyId: string };
    const listed = await run(["apikey", "list", "--org", orgId]);
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stdout).not.toContain(minted.apiKey);
    expect(JSON.parse(listed.stdout).items).toContainEqual(
      expect.objectContaining({
        id: minted.apiKeyId,
        scopes: ["read"],
        expiresAt: "2099-01-01T00:00:00.000Z",
      }),
    );
    const revoked = await run(["apikey", "revoke", "--org", orgId, "--id", minted.apiKeyId]);
    expect(revoked.code, revoked.stderr).toBe(0);
    expect((await listApiKeys(db, orgId)).some((key) => key.id === minted.apiKeyId)).toBe(false);
  });
});
afterAll(() => sqlite.close());
