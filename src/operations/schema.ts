import { z } from "@hono/zod-openapi";
import { cliWords, mcpToolName, type Operation } from "./types.js";

export const SCHEMA_VERSION = 1;

export function describeOperation(op: Operation) {
  return {
    id: op.id,
    summary: op.summary,
    risk: op.risk,
    scope: op.scope,
    idempotent: op.idempotent,
    localOnly: op.localOnly,
    mcp: op.mcp,
    cli: cliWords(op),
    mcpTool: op.mcp ? mcpToolName(op) : null,
    http: op.http ? { method: op.http.method.toUpperCase(), path: op.http.path } : null,
    input: z.toJSONSchema(op.input, { io: "input", unrepresentable: "any" }),
    output: op.output ? z.toJSONSchema(op.output, { io: "output", unrepresentable: "any" }) : null,
  };
}

export function describeSchema(operations: readonly Operation[]) {
  return { schemaVersion: SCHEMA_VERSION, operations: operations.map(describeOperation) };
}
