import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Scenario } from "../lib/scenario.js";

const draft = "https://json-schema.org/draft/2020-12/schema";
const operation = z.looseObject({
  id: z.string().min(1),
  summary: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
  output: z.record(z.string(), z.unknown()).nullable(),
});
const catalog = z.object({ schemaVersion: z.literal(1), operations: z.array(operation) });
const readKnown = operation.extend({
  input: z.object({
    $schema: z.literal(draft),
    type: z.literal("object"),
    properties: z.object({
      id: z.object({ type: z.literal("string"), format: z.literal("uuid") }),
    }),
    required: z.tuple([z.literal("id")]),
  }),
  output: z.object({
    $schema: z.literal(draft),
    type: z.literal("object"),
    properties: z.object({
      id: z.object({ type: z.literal("string"), format: z.literal("uuid") }),
      status: z.object({ type: z.literal("string") }),
    }),
    required: z.array(z.string()),
  }),
});

function json<T>(schema: z.ZodType<T>, text: string): T {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("schema command did not emit JSON");
  }
  const parsed = schema.safeParse(data);
  assert.ok(parsed.success, "schema command emitted an unexpected JSON shape");
  return parsed.data;
}

export const cliSchema: Scenario = {
  name: "cli-schema",
  summary:
    "Read the image's operation catalog and one contract; reject an unknown operation without emitting a schema.",
  proves: ["cli.schema.describe"],
  line: { kind: "legacy" },
  evidenceSecrets: [],
  checkJournal(journal) {
    assert.ok(journal.length === 0, "the schema command contacted a fake service");
  },
  async run({ cell, observe }) {
    const cli = (args: string[]) =>
      cell.cliResult(["schema", ...args], undefined, {
        TANGERINE_DB_PATH: "/nonexistent/verify-schema.db",
      });
    const success = async (args: string[]) => {
      const result = await cli(args);
      assert.ok(result.code === 0 && result.stderr === "", "schema command failed");
      assert.ok(
        cell.filterEvidence(result.stdout) === result.stdout,
        "schema output contained credential material",
      );
      return result.stdout;
    };
    const all = json(catalog, await success([]));
    const byId = new Map(all.operations.map((entry) => [entry.id, entry]));
    assert.ok(byId.size === all.operations.length, "schema catalog repeated an operation ID");
    const snapshot = json(
      catalog,
      await readFile(new URL("../../docs/headless/schema.json", import.meta.url), "utf8"),
    );
    const ids = [...byId.keys()].sort();
    assert.ok(
      isDeepStrictEqual(ids, snapshot.operations.map(({ id }) => id).sort()),
      "schema catalog does not match the committed operation IDs",
    );
    const self = byId.get("schema.describe");
    assert.ok(
      self?.localOnly === true && isDeepStrictEqual(self.cli, ["schema"]) && self.http === null,
      "schema catalog omitted the local schema operation",
    );

    const raw = await success(["work-order", "get"]);
    const known = json(readKnown, raw);
    const dotted = json(operation, await success(["work-order.get"]));
    const full = json(operation, raw);
    assert.ok(
      isDeepStrictEqual(full, dotted) && isDeepStrictEqual(byId.get("work-order.get"), full),
      "named schema disagreed with the catalog or dotted lookup",
    );

    const metadata = {
      id: known.id,
      risk: known.risk,
      scope: known.scope,
      idempotent: known.idempotent,
      localOnly: known.localOnly,
      cli: known.cli,
      mcp: known.mcp,
      mcpTool: known.mcpTool,
      http: known.http,
    };
    assert.ok(
      isDeepStrictEqual(metadata, {
        id: "work-order.get",
        risk: "read",
        scope: "read",
        idempotent: false,
        localOnly: false,
        cli: ["work-order", "show"],
        mcp: true,
        mcpTool: "work_order_get",
        http: { method: "GET", path: "/work-orders/{id}" },
      }) &&
        known.output.required.includes("id") &&
        known.output.required.includes("status"),
      "the published work order contract changed",
    );

    for (const [args, diagnostic] of [
      [["verify", "unknown-operation"], 'error: unknown operation "verify.unknown-operation"\n'],
      [["--org", "verify-org"], "error: schema does not take --org\n"],
    ] as const) {
      const rejected = await cli([...args]);
      assert.ok(
        rejected.code === 2 && rejected.stdout === "" && rejected.stderr === diagnostic,
        "schema usage refusal changed",
      );
    }
    observe("schema", {
      version: all.schemaVersion,
      operationIds: ids,
      metadata,
      input: known.input,
      output: full.output,
      unknown: "usage-error",
      organizationFlag: "usage-error",
    });
  },
};
