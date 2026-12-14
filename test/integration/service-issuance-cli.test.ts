import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli.js";
import { seedOrg, TEST_DATABASE_PATH, testDb } from "./db.js";
import { makePrivateDir } from "./private-dir.js";

process.env.TANGERINE_DB_PATH = TEST_DATABASE_PATH;
const { db, sqlite } = testDb();

describe("experimental service key CLI", () => {
  it("is gated and never prints the receipt secret", async () => {
    const { orgId } = await seedOrg(db);
    const dir = makePrivateDir(".service-cli-");
    const operation = randomUUID();
    let stdout = "";
    let stderr = "";
    const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    const previous = process.env.TANGERINE_EXPERIMENTAL_SERVICE_ISSUANCE;
    try {
      delete process.env.TANGERINE_EXPERIMENTAL_SERVICE_ISSUANCE;
      expect(
        await main(["service-key", "generation", "--org", orgId, "--generation", "1"]),
      ).not.toBe(0);
      process.env.TANGERINE_EXPERIMENTAL_SERVICE_ISSUANCE = "1";
      expect(await main(["service-key", "generation", "--org", orgId, "--generation", "1"])).toBe(
        0,
      );
      const args = [
        "--org",
        orgId,
        "--generation",
        "1",
        "--operation-id",
        operation,
        "--receipt-dir",
        dir,
      ];
      expect(await main(["service-key", "issue", ...args])).toBe(0);
      const receipt = JSON.parse(readFileSync(join(dir, `${operation}.json`), "utf8")) as {
        apiKey: string;
        keyHash: string;
      };
      expect(stdout).not.toContain(receipt.apiKey);
      expect(stderr).not.toContain(receipt.apiKey);
      expect(
        await main(["service-key", "cleanup", ...args, "--confirmed-hash", receipt.keyHash]),
      ).toBe(0);
      expect(await main(["service-key", "issue", ...args])).not.toBe(0);
    } finally {
      if (previous === undefined) delete process.env.TANGERINE_EXPERIMENTAL_SERVICE_ISSUANCE;
      else process.env.TANGERINE_EXPERIMENTAL_SERVICE_ISSUANCE = previous;
      out.mockRestore();
      err.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
afterAll(() => sqlite.close());
