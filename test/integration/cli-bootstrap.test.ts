import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli.js";
import { apiKeys, organizations } from "../../src/db/schema.js";
import { hashApiKey } from "../../src/http/auth.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());

const ENV = {
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "http://localhost:3000",
  TANGERINE_DB_PATH: TEST_DATABASE_PATH,
  ANTHROPIC_API_KEY: "test",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test",
};

const directory = mkdtempSync(join(tmpdir(), "tangerine-bootstrap-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

beforeEach(async () => {
  await truncateAll(db);
  for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
});
afterEach(() => vi.unstubAllEnvs());

async function run(
  argv: string[],
): Promise<{ code: number; stdout: string; stderr: string; console: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const logged: string[] = [];
  const capture = (sink: string[]) =>
    ((chunk: string | Uint8Array) => {
      sink.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capture(out));
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(capture(err));
  const consoles = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logged.push(format(...args));
    }),
  );
  try {
    const code = await main(argv);
    return { code, stdout: out.join(""), stderr: err.join(""), console: logged.join("\n") };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
    for (const spy of consoles) spy.mockRestore();
  }
}

let fileCounter = 0;
function outputFile(): string {
  fileCounter += 1;
  return join(directory, `bootstrap-${fileCounter}.json`);
}

const mode = (file: string) => statSync(file).mode & 0o777;

async function liveBootstrapKeys(orgId: string) {
  return db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.orgId, orgId), eq(apiKeys.name, "bootstrap"), isNull(apiKeys.revokedAt)));
}

describe("tangerine bootstrap", () => {
  it("creates one organization and writes the key only to a 0600 file", async () => {
    const file = outputFile();
    const result = await run([
      "bootstrap",
      "--name",
      "Acme Property Management",
      "--output-file",
      file,
    ]);

    expect(result.code).toBe(0);
    const stdout = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(Object.keys(stdout)).toEqual(["orgId"]);
    expect(result.stdout).not.toContain("tg_live_");
    expect(result.stderr).toBe("");

    expect(mode(file)).toBe(0o600);
    const written = JSON.parse(readFileSync(file, "utf8")) as { orgId: string; apiKey: string };
    expect(written.orgId).toBe(stdout.orgId);
    expect(written.apiKey).toMatch(/^tg_live_/);
    expect(result.stdout).not.toContain(written.apiKey);
    expect(result.console).not.toContain(written.apiKey);

    const orgs = await db.select().from(organizations);
    expect(orgs).toHaveLength(1);
    expect(orgs[0]?.name).toBe("Acme Property Management");
    const keys = await liveBootstrapKeys(written.orgId);
    expect(keys).toHaveLength(1);
    expect(keys[0]?.keyHash).toBe(hashApiKey(written.apiKey));
  });

  it("is idempotent: a second run revokes the first bootstrap key and mints a new one", async () => {
    const first = outputFile();
    const second = outputFile();
    const one = await run(["bootstrap", "--name", "Acme", "--output-file", first]);
    const two = await run(["bootstrap", "--name", "Acme", "--output-file", second]);

    expect(one.code).toBe(0);
    expect(two.code).toBe(0);
    const firstKey = JSON.parse(readFileSync(first, "utf8")) as { orgId: string; apiKey: string };
    const secondKey = JSON.parse(readFileSync(second, "utf8")) as { orgId: string; apiKey: string };
    expect(secondKey.orgId).toBe(firstKey.orgId);
    expect(secondKey.apiKey).not.toBe(firstKey.apiKey);

    expect(await db.select().from(organizations)).toHaveLength(1);
    const live = await liveBootstrapKeys(firstKey.orgId);
    expect(live).toHaveLength(1);
    expect(live[0]?.keyHash).toBe(hashApiKey(secondKey.apiKey));

    const [revoked] = await db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.keyHash, hashApiKey(firstKey.apiKey)));
    expect(revoked?.revokedAt).toBeInstanceOf(Date);
  });

  it("leaves the previous bootstrap key live when minting its replacement fails", async () => {
    const first = outputFile();
    expect((await run(["bootstrap", "--name", "Acme", "--output-file", first])).code).toBe(0);
    const firstKey = JSON.parse(readFileSync(first, "utf8")) as { orgId: string; apiKey: string };

    sqlite.exec(
      "CREATE TRIGGER refuse_bootstrap_mint BEFORE INSERT ON api_keys WHEN NEW.name = 'bootstrap' BEGIN SELECT RAISE(ABORT, 'mint refused'); END",
    );
    try {
      const failed = await run(["bootstrap", "--name", "Acme", "--output-file", outputFile()]);
      expect(failed.code).not.toBe(0);
    } finally {
      sqlite.exec("DROP TRIGGER refuse_bootstrap_mint");
    }

    const live = await liveBootstrapKeys(firstKey.orgId);
    expect(live.map((key) => key.keyHash)).toEqual([hashApiKey(firstKey.apiKey)]);
  });

  it("refuses more than one organization without --org and accepts the one it names", async () => {
    const a = await run(["org", "create", "--name", "First"]);
    const b = await run(["org", "create", "--name", "Second"]);
    const firstOrg = (JSON.parse(a.stdout) as { orgId: string }).orgId;
    const secondOrg = (JSON.parse(b.stdout) as { orgId: string }).orgId;

    const refused = await run(["bootstrap", "--name", "Acme", "--output-file", outputFile()]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("more than one organization exists");
    expect(await db.select().from(organizations)).toHaveLength(2);

    const file = outputFile();
    const chosen = await run([
      "bootstrap",
      "--name",
      "Acme",
      "--org",
      secondOrg,
      "--output-file",
      file,
    ]);
    expect(chosen.code).toBe(0);
    expect(JSON.parse(chosen.stdout)).toEqual({ orgId: secondOrg });
    expect(await liveBootstrapKeys(secondOrg)).toHaveLength(1);
    expect(await liveBootstrapKeys(firstOrg)).toHaveLength(0);

    const unknown = await run([
      "bootstrap",
      "--name",
      "Acme",
      "--org",
      "00000000-0000-4000-8000-000000000000",
      "--output-file",
      outputFile(),
    ]);
    expect([unknown.code, unknown.stderr]).toEqual([
      3,
      "error: organization 00000000-0000-4000-8000-000000000000 not found\n",
    ]);
  });

  it("refuses a symlink at the output path and commits before writing", async () => {
    const target = join(directory, "symlink-target.json");
    const link = join(directory, "symlink-output.json");
    writeFileSync(target, "untouched", { mode: 0o600 });
    symlinkSync(target, link);

    const result = await run(["bootstrap", "--name", "Acme", "--output-file", link]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("cannot write --output-file");
    expect(readFileSync(target, "utf8")).toBe("untouched");
    expect(await db.select().from(organizations)).toHaveLength(1);
  });

  it("narrows an existing file to 0600 and refuses a missing output file flag", async () => {
    const file = outputFile();
    writeFileSync(file, "stale", { mode: 0o644 });
    expect(mode(file)).toBe(0o644);
    const result = await run(["bootstrap", "--name", "Acme", "--output-file", file]);
    expect(result.code).toBe(0);
    expect(mode(file)).toBe(0o600);

    const missing = await run(["bootstrap", "--name", "Acme"]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("--output-file");
  });
});

describe("tangerine apikey revoke", () => {
  it("sets the revocation column, keeps the first revocation time, and leaves create working", async () => {
    const { orgId } = await seedOrg(db);
    const created = await run(["apikey", "create", "--org", orgId, "--name", "integrations"]);
    expect(created.code).toBe(0);
    const { apiKeyId } = JSON.parse(created.stdout) as { apiKeyId: string };

    const revoked = await run(["apikey", "revoke", "--id", apiKeyId]);
    expect(revoked.code).toBe(0);
    expect(JSON.parse(revoked.stdout)).toEqual({ apiKeyId, revoked: true });
    const [row] = await db.select().from(apiKeys).where(eq(apiKeys.id, apiKeyId));
    expect(row?.revokedAt).toBeInstanceOf(Date);
    const firstRevocation = row?.revokedAt?.getTime();

    const again = await run(["apikey", "revoke", "--id", apiKeyId]);
    expect(again.code).toBe(0);
    const [unchanged] = await db.select().from(apiKeys).where(eq(apiKeys.id, apiKeyId));
    expect(unchanged?.revokedAt?.getTime()).toBe(firstRevocation);

    const unknown = await run(["apikey", "revoke", "--id", "00000000-0000-4000-8000-000000000000"]);
    expect(unknown.code).toBe(4);
    expect(unknown.stderr).toContain("not found");
  });
});
