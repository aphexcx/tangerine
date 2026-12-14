import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { type AuthEnv, apiKeyAuth } from "../http/auth.js";
import { API_BODY_LIMIT_BYTES, BODY_TIMEOUT_MS } from "../http/body-limits.js";
import { ApiError, errorHandler } from "../http/errors.js";
import { apiRateLimit } from "../http/rate-limit.js";
import type { Actor } from "../operations/types.js";
import { isSuspended, SUSPENDED_ERROR } from "../service-state.js";
import { packageVersion } from "../version.js";
import { createMcpHandler, type McpServerOptions } from "./server.js";

export type McpHttpOptions = McpServerOptions & { path: string; rateLimit?: boolean };

async function readBody(request: Request): Promise<Uint8Array> {
  const length = request.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > API_BODY_LIMIT_BYTES)) {
    throw new HTTPException(413, { message: "request body too large" });
  }
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new HTTPException(408, { message: "request body timeout" })),
        BODY_TIMEOUT_MS,
      );
    });
    while (true) {
      const part = await Promise.race([reader.read(), timeout]);
      if (part.done) break;
      size += part.value.byteLength;
      if (size > API_BODY_LIMIT_BYTES)
        throw new HTTPException(413, { message: "request body too large" });
      chunks.push(part.value);
    }
    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return body;
  } catch (err) {
    void reader.cancel().catch(() => {});
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function createMcpApp(options: McpHttpOptions): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const handler = createMcpHandler(options);
  const expected = new URL(options.config.PUBLIC_BASE_URL);
  const path = options.path;

  app.use(path, async (c, next) => {
    const host = c.req.header("host");
    const origin = c.req.header("origin");
    if (
      !host ||
      host.toLowerCase() !== expected.host.toLowerCase() ||
      (origin && origin !== expected.origin)
    ) {
      return c.json({ error: { code: "forbidden", message: "invalid host or origin" } }, 403);
    }
    if (isSuspended(options.config)) return c.json({ error: SUSPENDED_ERROR }, 503);
    return next();
  });
  app.use(path, apiKeyAuth(options.db));
  if (options.rateLimit !== false) {
    app.use(
      path,
      apiRateLimit(
        options.config.API_RATE_LIMIT_REQUESTS,
        options.config.API_RATE_LIMIT_WINDOW_SECONDS,
      ),
    );
  }

  app.post(path, async (c) => {
    const actor: Actor = {
      surface: "mcp",
      orgId: c.get("orgId"),
      keyId: c.get("apiKeyId"),
      scopes: c.get("scopes"),
      propertyIds: c.get("propertyIds"),
      ip: c.req.header("x-forwarded-for") ?? undefined,
    };
    const bytes = await readBody(c.req.raw);
    const server = new Server(
      { name: "tangerine", version: packageVersion() },
      { capabilities: { tools: { listChanged: false } } },
    );
    const invoke = async (method: string, params: unknown) => {
      const response = await handler.handle({ jsonrpc: "2.0", id: 1, method, params }, actor);
      if (!response || Array.isArray(response)) throw new McpError(-32603, "internal error");
      if ("error" in response)
        throw new McpError(response.error.code, response.error.message, response.error.data);
      return response.result;
    };
    server.setRequestHandler(
      ListToolsRequestSchema,
      async () => (await invoke("tools/list", {})) as never,
    );
    server.setRequestHandler(
      CallToolRequestSchema,
      async (request) => (await invoke("tools/call", request.params)) as never,
    );
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    try {
      const request = new Request(c.req.url, {
        method: "POST",
        headers: c.req.raw.headers,
        body: bytes,
      });
      return await transport.handleRequest(request);
    } finally {
      await server.close();
    }
  });

  app.on(["GET", "DELETE"], path, (c) =>
    c.json({ error: { code: "method_not_allowed", message: "stateless transport" } }, 405, {
      Allow: "POST",
    }),
  );
  app.onError((err, c) => {
    if (err instanceof HTTPException && err.status === 401) {
      const body =
        err instanceof ApiError
          ? err.body()
          : { error: { code: "unauthorized", message: err.message } };
      return c.json(body, 401, { "WWW-Authenticate": 'Bearer realm="tangerine"' });
    }
    return errorHandler(options.log)(err, c);
  });
  return app;
}
