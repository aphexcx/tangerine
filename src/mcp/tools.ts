import { z } from "@hono/zod-openapi";
import { OPERATIONS } from "../operations/registry.js";
import { type Actor, isLocalOperator, mcpToolName, type Operation } from "../operations/types.js";

export type ToolAnnotations = {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
};

export type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
};

function isVisible(op: Operation, actor: Actor): boolean {
  if (!op.mcp) return false;
  if (!isLocalOperator(actor) && (!op.http || op.risk === "credential")) return false;
  if (op.localOnly && !isLocalOperator(actor)) return false;
  return actor.scopes.includes(op.scope) || (op.anyKey === true && actor.keyId !== null);
}

function toTool(op: Operation): ToolDefinition {
  const inputSchema = z.toJSONSchema(op.input, { io: "input", unrepresentable: "any" }) as Record<
    string,
    unknown
  >;
  if (op.idempotencyKey || op.idempotent) {
    inputSchema.properties = {
      ...(inputSchema.properties as Record<string, unknown>),
      idempotencyKey: { type: "string", minLength: 1, maxLength: 128 },
    };
    if (op.idempotencyKey === "required")
      inputSchema.required = [...((inputSchema.required as string[]) ?? []), "idempotencyKey"];
  }
  return {
    name: mcpToolName(op),
    description: op.summary,
    inputSchema,
    ...(op.output
      ? {
          outputSchema: z.toJSONSchema(op.output, {
            io: "output",
            unrepresentable: "any",
          }) as Record<string, unknown>,
        }
      : {}),
    annotations: {
      title: op.summary,
      readOnlyHint: op.risk === "read",
      destructiveHint: op.risk === "destructive",
      idempotentHint: op.idempotent,
    },
  };
}

export function buildTools(actor: Actor, bridgeAvailable = false): ToolDefinition[] {
  return OPERATIONS.filter(
    (op) => (bridgeAvailable || !op.id.startsWith("lines.")) && isVisible(op, actor),
  ).map(toTool);
}

export function toolIndex(actor?: Actor): Map<string, Operation> {
  const index = new Map<string, Operation>();
  for (const op of OPERATIONS) {
    if (
      !op.mcp ||
      (actor && !isLocalOperator(actor) && (!op.http || op.localOnly || op.risk === "credential"))
    )
      continue;
    index.set(mcpToolName(op), op);
  }
  for (const op of OPERATIONS) {
    if (
      !op.mcp ||
      (actor && !isLocalOperator(actor) && (!op.http || op.localOnly || op.risk === "credential"))
    )
      continue;
    if (!index.has(op.id)) index.set(op.id, op);
  }
  return index;
}
