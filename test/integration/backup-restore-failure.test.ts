import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli.js";
import { TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

vi.mock("../../src/db/restore-drill.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/db/restore-drill.js")>();
  return {
    ...actual,
    restoreAndCheck: () => {
      throw new Error("litestream: no generations found for this replica");
    },
  };
});

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());

const dir = mkdtempSync(join(tmpdir(), "tangerine-restore-failure-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

beforeEach(async () => {
  await truncateAll(db);
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("PUBLIC_BASE_URL", "http://localhost:3000");
  vi.stubEnv("TANGERINE_DB_PATH", TEST_DATABASE_PATH);
  vi.stubEnv("LITESTREAM_CONFIG", undefined);
  vi.stubEnv("LITESTREAM_S3_BUCKET", "test-replica");
});
afterEach(() => vi.unstubAllEnvs());

async function run(argv: string[]) {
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
    return { code: await main(argv), stdout: out.join(""), stderr: err.join("") };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

describe("backup restore", () => {
  it("prints Litestream's own failure", async () => {
    const output = join(dir, "restored.db");
    const result = await run(["backup", "restore", "--output", output, "--yes"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(
      `restore into ${output} failed: litestream: no generations found for this replica`,
    );
  });

  it("refuses a sidecar of the live database that does not exist yet, reached through a link", async () => {
    const link = join(dir, "linked-data");
    symlinkSync(dirname(TEST_DATABASE_PATH), link);
    const output = join(link, `${basename(TEST_DATABASE_PATH)}-journal`);
    const result = await run(["backup", "restore", "--output", output, "--yes"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch("refusing to restore over the live database");
  });
});
