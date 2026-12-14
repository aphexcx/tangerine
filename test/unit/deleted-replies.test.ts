import { z } from "@hono/zod-openapi";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import * as schema from "../../src/db/schema.js";
import { OPERATIONS, operationById } from "../../src/operations/registry.js";
import { DELETED_RECORD_REPLIES, PROPERTY_CASCADE_REPLIES } from "../../src/storage/idempotency.js";

type JsonSchema = { properties?: Record<string, JsonSchema>; items?: JsonSchema };

function outputHas(replyId: string, path: string): boolean {
  const reply = operationById(replyId);
  let node: JsonSchema | undefined = reply?.output
    ? (z.toJSONSchema(reply.output, { io: "output" }) as JsonSchema)
    : undefined;
  for (const segment of path.replace(/^\$\./, "").split(".")) {
    const [, field, index] = /^([^[]+)(\[\d+\])?$/.exec(segment) ?? [];
    node = field === undefined ? undefined : node?.properties?.[field];
    if (index) node = node?.items;
  }
  return node !== undefined;
}

function tablesCascadingFromProperties(): string[] {
  const tables = (Object.values(schema) as unknown[]).filter(
    (t): t is SQLiteTable => t instanceof SQLiteTable,
  );
  const cascading = new Set(["properties"]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const table of tables) {
      const config = getTableConfig(table);
      if (cascading.has(config.name)) continue;
      const cascades = config.foreignKeys.some(
        (fk) =>
          fk.onDelete === "cascade" &&
          cascading.has(getTableConfig(fk.reference().foreignTable as SQLiteTable).name),
      );
      if (cascades) {
        cascading.add(config.name);
        grew = true;
      }
    }
  }
  cascading.delete("properties");
  return [...cascading].sort();
}

describe("stored replies of deleted records", () => {
  it("names, for every delete operation, the stored replies it redacts", () => {
    const deletes = OPERATIONS.filter((op) => op.http?.method === "delete").map((op) => op.id);
    expect(Object.keys(DELETED_RECORD_REPLIES).sort()).toEqual([...deletes].sort());
    for (const [deleteId, { input, replies }] of Object.entries(DELETED_RECORD_REPLIES)) {
      const op = operationById(deleteId);
      expect(op?.transactional, `${deleteId} must run in one transaction`).toBe(true);
      expect(op?.http?.path, `${deleteId} takes the deleted id as {${input}}`).toContain(
        `{${input}}`,
      );
      for (const [replyId, path] of Object.entries(replies)) {
        const reply = operationById(replyId);
        expect(reply?.idempotent, `${replyId} stores a reply`).toBe(true);
        const field = path.replace(/^\$\./, "");
        const output = reply?.output ? z.toJSONSchema(reply.output, { io: "output" }) : {};
        expect(
          Object.keys((output as { properties?: object }).properties ?? {}),
          `${replyId} ${path}`,
        ).toContain(field);
      }
    }
  });

  it("covers every stored reply that names a deletable record by id", () => {
    const covered = new Set(
      Object.values(DELETED_RECORD_REPLIES).flatMap(({ replies }) => Object.keys(replies)),
    );
    const prefixes = Object.keys(DELETED_RECORD_REPLIES).map((id) =>
      id.slice(0, id.lastIndexOf(".") + 1),
    );
    const missing = OPERATIONS.filter(
      (op) =>
        op.idempotent &&
        op.http?.method !== "delete" &&
        /\.(create|update)$/.test(op.id) &&
        prefixes.includes(op.id.slice(0, op.id.lastIndexOf(".") + 1)) &&
        !covered.has(op.id),
    ).map((op) => op.id);
    expect(missing).toEqual([]);
  });

  it("redacts, on property delete, the stored replies of every table the delete cascades to", () => {
    expect(Object.keys(PROPERTY_CASCADE_REPLIES).sort()).toEqual(tablesCascadingFromProperties());
    const seen = new Map<string, string>();
    for (const [table, replies] of Object.entries(PROPERTY_CASCADE_REPLIES)) {
      for (const [replyId, path] of Object.entries(replies)) {
        expect(
          seen.get(replyId),
          `${replyId} is listed under ${table} and ${seen.get(replyId)}`,
        ).toBe(undefined);
        seen.set(replyId, table);
        expect(operationById(replyId)?.idempotent, `${replyId} stores a reply`).toBe(true);
        expect(outputHas(replyId, path), `${replyId} reply has ${path}`).toBe(true);
      }
    }
  });
});
