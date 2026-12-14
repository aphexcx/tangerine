import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it("discovers future lifecycle modules and detects documentation drift", () => {
  const root = mkdtempSync(join(tmpdir(), "state-machine-docs-"));
  const generator = resolve("scripts/generate-state-machines.ts");
  const tsx = resolve("node_modules/tsx/dist/loader.mjs");
  const run = (...args: string[]) =>
    execFileSync(process.execPath, ["--import", tsx, generator, ...args], {
      cwd: root,
      stdio: "pipe",
    });
  try {
    mkdirSync(join(root, "src/nested"), { recursive: true });
    writeFileSync(
      join(root, "src/nested/example-lifecycle.ts"),
      'export const transitions = [{ from: "open", event: "close", to: "closed" }];\n',
    );
    run();
    expect(readFileSync(join(root, "docs/state-machines/example.md"), "utf8")).toContain(
      "open --> closed: close",
    );
    expect(readFileSync(join(root, "docs/state-machines/README.md"), "utf8")).toContain(
      "[Example](example.md)",
    );
    expect(() => run("--check")).not.toThrow();
    writeFileSync(join(root, "docs/state-machines/example.md"), "outdated\n");
    expect(() => run("--check")).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
