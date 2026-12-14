import { randomUUID } from "node:crypto";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { ApiError } from "../http/errors.js";
import type { Logger } from "../logger.js";
import { lineBridge } from "../operations/bridge-services.js";
import { bridgeConfigured, bridgeRequest } from "../operations/control-plane-bridge.js";
import { runOperation } from "../operations/run.js";
import { type Actor, isLocalOperator, type OperationServices } from "../operations/types.js";
import { packageVersion } from "../version.js";
import {
  error,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  INVALID_REQUEST,
  type JsonRpcId,
  type JsonRpcResponse,
  LATEST_PROTOCOL_VERSION,
  METHOD_NOT_FOUND,
  result,
  SERVER_ERROR,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "./protocol.js";
import { buildTools, toolIndex } from "./tools.js";

export type McpServerOptions = {
  db: Db;
  config: Config;
  log: Logger;
  services: OperationServices;
};

export type McpHandler = {
  handle(message: unknown, actor: Actor): Promise<JsonRpcResponse | JsonRpcResponse[] | null>;
};

class RpcFault extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export function createMcpHandler(options: McpServerOptions): McpHandler {
  async function handleOne(message: unknown, actor: Actor): Promise<JsonRpcResponse | null> {
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      return error(null, INVALID_REQUEST, "invalid request");
    }
    const record = message as Record<string, unknown>;
    const id = idOf(record);
    const method = record.method;
    if (record.jsonrpc !== "2.0" || typeof method !== "string") {
      return error(id, INVALID_REQUEST, "invalid request");
    }
    if (!("id" in record)) return null;

    try {
      switch (method) {
        case "initialize":
          return result(id, initializeResult(record.params));
        case "ping":
          return result(id, {});
        case "tools/list":
          return result(id, { tools: buildTools(actor, await lineBridgeAvailable(actor)) });
        case "tools/call":
          return result(id, await callTool(record.params, actor));
        case "notifications/initialized":
        case "notifications/cancelled":
          return null;
        default:
          return error(id, METHOD_NOT_FOUND, `method not found: ${method}`);
      }
    } catch (err) {
      return errorFor(id, err);
    }
  }

  async function lineBridgeAvailable(actor: Actor): Promise<boolean> {
    if (!bridgeConfigured(options.config) || !actor.keyId) return false;
    try {
      const value = await bridgeRequest(options.config, actor, {
        bridge: lineBridge,
        method: "GET",
        suffix: "/capabilities",
        requestId: randomUUID(),
      });
      return (
        typeof value === "object" &&
        value !== null &&
        (value as { available?: unknown }).available === true
      );
    } catch {
      return false;
    }
  }

  async function callTool(params: unknown, actor: Actor): Promise<unknown> {
    if (typeof params !== "object" || params === null || Array.isArray(params)) {
      throw new RpcFault(INVALID_PARAMS, "params must be an object");
    }
    const record = params as Record<string, unknown>;
    if (typeof record.name !== "string" || record.name.length === 0) {
      throw new RpcFault(INVALID_PARAMS, "name must be a non-empty string");
    }
    const rawArguments = record.arguments ?? {};
    if (typeof rawArguments !== "object" || rawArguments === null || Array.isArray(rawArguments)) {
      throw new RpcFault(INVALID_PARAMS, "arguments must be an object");
    }
    const op = toolIndex(actor).get(record.name);
    if (!op) throw new RpcFault(INVALID_PARAMS, `unknown tool: ${record.name}`);
    if (op.id.startsWith("lines.") && !bridgeConfigured(options.config))
      throw new RpcFault(INVALID_PARAMS, `unknown tool: ${record.name}`);
    if (op.localOnly && !isLocalOperator(actor)) {
      throw new ApiError(
        501,
        "operation_local_only",
        `${op.id} runs against the local store: use a local CLI invocation or the local stdio MCP transport`,
      );
    }

    const { idempotencyKey: rawKey, ...fields } = rawArguments as Record<string, unknown>;
    if (
      rawKey !== undefined &&
      !op.idempotencyKey &&
      !op.idempotent &&
      (op.strictInput || op.notIdempotent !== undefined)
    ) {
      throw new RpcFault(INVALID_PARAMS, "Unexpected idempotencyKey");
    }
    if (
      (op.idempotencyKey === "optional" || op.idempotent) &&
      rawKey !== undefined &&
      (typeof rawKey !== "string" || !/^[\x21-\x7e]{1,128}$/.test(rawKey))
    ) {
      throw new RpcFault(INVALID_PARAMS, "Invalid idempotencyKey");
    }
    const idempotencyKey = typeof rawKey === "string" && rawKey.length > 0 ? rawKey : undefined;
    const parsed = op.input.safeParse(fields);
    if (!parsed.success) {
      throw new RpcFault(INVALID_PARAMS, "invalid params", {
        code: "validation_error",
        issues: parsed.error.issues,
      });
    }

    const requestId = randomUUID();
    const run = await runOperation(op, parsed.data, {
      db: options.db,
      config: options.config,
      log: options.log,
      services: options.services,
      actor: { ...actor, requestId },
      requestId,
      idempotencyKey,
    });
    const body = run.body ?? null;
    return {
      content: [{ type: "text", text: JSON.stringify(body) }],
      ...(isStructured(body) ? { structuredContent: body } : {}),
    };
  }

  async function handle(
    message: unknown,
    actor: Actor,
  ): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
    if (Array.isArray(message)) {
      if (message.length === 0) return error(null, INVALID_REQUEST, "empty batch");
      const responses: JsonRpcResponse[] = [];
      for (const item of message) {
        const response = await handleOne(item, actor);
        if (response) responses.push(response);
      }
      return responses.length > 0 ? responses : null;
    }
    return handleOne(message, actor);
  }

  return { handle };
}

function initializeResult(params: unknown): Record<string, unknown> {
  const requested =
    typeof params === "object" && params !== null && !Array.isArray(params)
      ? (params as Record<string, unknown>).protocolVersion
      : undefined;
  const protocolVersion =
    typeof requested === "string" &&
    (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
      ? requested
      : LATEST_PROTOCOL_VERSION;
  return {
    protocolVersion,
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: "tangerine", version: packageVersion() },
  };
}

function idOf(record: Record<string, unknown>): JsonRpcId {
  const id = record.id;
  return typeof id === "string" || typeof id === "number" || id === null ? id : null;
}

function isStructured(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorFor(id: JsonRpcId, err: unknown): JsonRpcResponse {
  if (err instanceof RpcFault) return error(id, err.code, err.message, err.data);
  if (err instanceof ApiError) {
    if (err.code === "validation_error") {
      return error(id, INVALID_PARAMS, err.message, {
        code: "validation_error",
        issues: err.details,
      });
    }
    if (err.code === "internal_error") {
      return error(id, INTERNAL_ERROR, "internal error", { code: err.code, status: err.status });
    }
    return error(id, SERVER_ERROR, err.message, {
      code: err.code,
      status: err.status,
      ...(err.details === undefined ? {} : { details: err.details }),
    });
  }
  return error(id, INTERNAL_ERROR, "internal error");
}
