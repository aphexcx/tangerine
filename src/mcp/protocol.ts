export const JSONRPC_VERSION = "2.0";

export const LATEST_PROTOCOL_VERSION = "2025-06-18";

/** Revisions a client may negotiate. The server echoes one of these or answers with the latest. */
export const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18"] as const;

export type JsonRpcId = string | number | null;

export type JsonRpcErrorObject = {
  code: number;
  message: string;
  data?: unknown;
};

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: JsonRpcErrorObject };

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

export const SERVER_ERROR = -32000;

export function result(id: JsonRpcId, value: unknown): JsonRpcResponse {
  return { jsonrpc: JSONRPC_VERSION, id, result: value };
}

export function error(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: JSONRPC_VERSION,
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}
