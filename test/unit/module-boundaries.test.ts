import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OPERATIONS } from "../../src/operations/registry.js";

const SRC = fileURLToPath(new URL("../../src", import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

function valueImports(path: string): string[] {
  const text = readFileSync(path, "utf8");
  return [
    ...text.matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+"([^"]+)";/gms),
    ...text.matchAll(/^import\s+"([^"]+)";/gm),
    ...text.matchAll(/\bimport\(\s*"([^"]+)"\s*\)/g),
  ].map((match) => match[1] ?? "");
}

const relativeToSrc = (path: string) => relative(SRC, path);

describe("the MCP server", () => {
  it("is a transport the CLI starts, never an operation in the registry", () => {
    const fromOperations = sources(join(SRC, "operations")).filter((path) =>
      readFileSync(path, "utf8").match(/(?:from\s+|\bimport\(\s*)"[./]*\/mcp\//),
    );
    expect(fromOperations.map(relativeToSrc)).toEqual([]);
    expect(OPERATIONS.filter((op) => op.id.split(".")[0] === "mcp").map((op) => op.id)).toEqual([]);
    expect(readFileSync(join(SRC, "cli.ts"), "utf8")).toContain('import("./mcp/index.js")');
  });

  it("keeps tool discovery and validation in the handler, out of the stdio and HTTP transports", () => {
    for (const transport of ["stdio.ts", "http.ts"]) {
      const imports = valueImports(join(SRC, "mcp", transport));
      expect(
        imports.filter(
          (from) => from === "./tools.js" || from.startsWith("../operations/") || from === "zod",
        ),
        transport,
      ).toEqual([]);
    }
  });
});

describe("operation handlers", () => {
  it("never import the database driver directly; they use the database they are given", () => {
    const driver = new Set(["db/client.ts", "db/sqlite.ts"]);
    const reached = sources(join(SRC, "operations", "handlers")).flatMap((path) =>
      valueImports(path)
        .filter(
          (from) =>
            from.startsWith("drizzle-orm/sqlite-proxy") ||
            (from.startsWith(".") &&
              driver.has(relativeToSrc(resolve(dirname(path), from)).replace(/\.js$/, ".ts"))),
        )
        .map((from) => `${relativeToSrc(path)} -> ${from}`),
    );
    expect(reached).toEqual([]);
  });
});

describe("conversation completion events", () => {
  it("are named only by the shared serializer, the type unions, the envelope schema and the usage projection", () => {
    const named = Object.fromEntries(
      sources(SRC).flatMap((path) => {
        const count = [
          ...readFileSync(path, "utf8").matchAll(/"(?:call|conversation)\.completed"/g),
        ].length;
        return count === 0 ? [] : [[relativeToSrc(path), count]];
      }),
    );
    expect(named).toEqual({
      "db/schema.ts": 2,
      "http/schemas.ts": 2,
      "telemetry/catalog.ts": 2,
      "telemetry/usage.ts": 2,
      "webhooks/enqueue.ts": 2,
    });
  });
});
