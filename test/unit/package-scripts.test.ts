import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  scripts: Record<string, string>;
};

describe("package.json scripts", () => {
  it.each(["dev", "start", "cli", "db:migrate"])("%s reads .env when it exists", (name) => {
    expect(pkg.scripts[name]).toContain("--env-file-if-exists=.env");
  });
});
