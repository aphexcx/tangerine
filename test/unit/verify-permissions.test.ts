import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it.each([0o077, 0o000])("prepares public faketime assets under umask %s", (mask) => {
  const parent = mkdtempSync(join(tmpdir(), "verify-permissions-"));
  chmodSync(parent, 0o700);
  try {
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
          import assert from "node:assert/strict";
          import { mkdirSync, statSync, writeFileSync } from "node:fs";
          import { join } from "node:path";
          import { prepareFaketimeAssets } from ${JSON.stringify(new URL("../../verify/lib/permissions.ts", import.meta.url).href)};
          process.umask(${mask});
          const parent = ${JSON.stringify(parent)};
          const directory = join(parent, "faketime");
          const library = join(directory, "libfaketime.so.1");
          mkdirSync(directory);
          writeFileSync(library, "public library", { mode: 0o600 });
          prepareFaketimeAssets(directory);
          assert.equal(statSync(directory).mode & 0o777, 0o755);
          assert.equal(statSync(library).mode & 0o777, 0o644);
          assert.equal(statSync(parent).mode & 0o777, 0o700);
        `,
      ],
      { encoding: "utf8" },
    );
    expect(child.stderr).toBe("");
    expect(child.status).toBe(0);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
