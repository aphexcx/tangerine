import { afterAll, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

vi.mock("../../src/db/restore-drill.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/db/restore-drill.js")>();
  return {
    ...actual,
    restoreAndCheck: () => globalThis.__drillReport,
  };
});

declare global {
  var __drillReport: {
    ok: boolean;
    problems: string[];
    counts: Record<string, [number, number]>;
    details: string[];
  };
}

const { db, sqlite } = testDb();
process.env.TANGERINE_DB_PATH = TEST_DATABASE_PATH;
process.env.LITESTREAM_S3_BUCKET = "test-replica";
process.env.NODE_ENV = "test";

async function run(argv: string[]): Promise<{ code: number; stdout: string }> {
  const out: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  try {
    const code = await main(argv);
    return { code, stdout: out.join("") };
  } finally {
    stdout.mockRestore();
  }
}

describe("backup verify exit code", () => {
  it("exits 1 and still prints the report when the drill fails", async () => {
    globalThis.__drillReport = {
      ok: false,
      problems: ["calls: live has 3 row(s), the restore has none"],
      counts: { calls: [3, 0] },
      details: [],
    };
    await truncateAll(db);
    await seedOrg(db);
    const result = await run(["backup", "verify"]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false });
  });

  it("exits 0 when the drill agrees", async () => {
    globalThis.__drillReport = { ok: true, problems: [], counts: {}, details: [] };
    await truncateAll(db);
    await seedOrg(db);
    const result = await run(["backup", "verify"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, problems: [], counts: {}, details: [] });
  });
});

afterAll(() => sqlite.close());
