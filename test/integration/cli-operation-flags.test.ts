import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readCredentialFile } from "../../src/cli/credential-file.js";
import { type CliIo, main } from "../../src/cli.js";
import { createApiKey } from "../../src/storage/api-keys.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());

beforeEach(async () => {
  await truncateAll(db);
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("TANGERINE_DB_PATH", TEST_DATABASE_PATH);
  vi.stubEnv("TANGERINE_DATA_DIR", undefined);
  vi.stubEnv("TANGERINE_MODE", undefined);
});
afterEach(() => vi.unstubAllEnvs());

async function run(argv: string[], io: CliIo = {}) {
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
    return { code: await main(argv, io), stdout: out.join(""), stderr: err.join("") };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

describe("confirmation", () => {
  it("asks only before an irreversible operation", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const { row } = await createApiKey(db, orgId, "spare");

    const routing = await run([
      "property",
      "set-phone",
      "--org",
      orgId,
      "--property",
      propertyId,
      "--phone",
      "+15550001234",
    ]);
    expect(routing.code, routing.stderr).toBe(0);
    const credential = await run(["apikey", "revoke", "--org", orgId, "--id", row.id]);
    expect(credential.code, credential.stderr).toBe(0);

    const destructive = await run(["property", "delete", "--org", orgId, "--id", propertyId]);
    expect(destructive.code).toBe(2);
    expect(destructive.stderr).toMatch(/pass --yes/);
  });
});

describe("--all", () => {
  it("refuses an unpaginated list", async () => {
    const { orgId } = await seedOrg(db);
    const result = await run(["apikey", "list", "--all", "--org", orgId]);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch("apikey.list is not a paginated list; --all cannot page it");
  });

  it("stops a cursor that never ends after 1000 pages and names the cursor to resume from", async () => {
    let requests = 0;
    const fetchImpl = (async () => {
      requests++;
      return new Response(
        JSON.stringify({ items: [{ id: String(requests) }], nextCursor: "again" }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }) as typeof fetch;
    const result = await run(
      [
        "--mode",
        "remote",
        "--api-url",
        "http://api.test",
        "--api-key",
        "tk_test",
        "property",
        "list",
        "--all",
      ],
      { fetchImpl },
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(
      "--all stopped after 1000 pages with more to read; resume from cursor again",
    );
    expect(requests).toBe(1000);
  });
});

describe("local services", () => {
  it("runs an operation that needs no model without a model provider key", async () => {
    const { orgId } = await seedOrg(db);
    vi.stubEnv("TANGERINE_LLM_PROVIDER", "openai");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const result = await run(["property", "list", "--org", orgId]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).items).toHaveLength(1);
  });
});

describe("credential size", () => {
  const dir = mkdtempSync(join(tmpdir(), "tangerine-credential-size-"));
  const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  afterEach(() => {
    if (stdin) Object.defineProperty(process, "stdin", stdin);
  });

  const padded = (bytes: number) => `{}${" ".repeat(bytes - 2)}`;

  async function connectWithStdin(orgId: string, text: string) {
    Object.defineProperty(process, "stdin", {
      configurable: true,
      value: Readable.from([Buffer.from(text)]),
    });
    return run(["pms", "connect", "--org", orgId, "--kind", "nosuch", "--account", "acme"]);
  }

  it("holds a credential file and standard input to the same 64 KiB ceiling", async () => {
    const { orgId } = await seedOrg(db);
    const atCeiling = join(dir, "at-ceiling.json");
    const overCeiling = join(dir, "over-ceiling.json");
    writeFileSync(atCeiling, padded(64 * 1024));
    writeFileSync(overCeiling, padded(64 * 1024 + 1));
    chmodSync(atCeiling, 0o600);
    chmodSync(overCeiling, 0o600);

    expect(readCredentialFile(atCeiling)).toEqual({});
    expect(() => readCredentialFile(overCeiling)).toThrow("is larger than 64 KiB");

    const accepted = await connectWithStdin(orgId, padded(64 * 1024));
    expect(accepted.stderr).not.toMatch("larger than 64 KiB");
    const refused = await connectWithStdin(orgId, padded(64 * 1024 + 1));
    expect(refused.code).toBe(2);
    expect(refused.stderr).toMatch("standard input is larger than 64 KiB");
  });
});

describe("legacy pms disconnect", () => {
  it("takes --yes as the confirmation, not as a flag of the command", async () => {
    const { orgId } = await seedOrg(db);
    const result = await run(["pms", "disconnect", "--org", orgId, "--yes"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch("the organization has no live PMS connection");
  });
});
