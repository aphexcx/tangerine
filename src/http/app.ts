import { createHash } from "node:crypto";
import { OpenAPIHono, type OpenAPIHonoOptions } from "@hono/zod-openapi";
import { SpanKind } from "@opentelemetry/api";
import type { MiddlewareHandler } from "hono";
import { requestId } from "hono/request-id";
import type { Deps } from "../deps.js";
import type { Logger } from "../logger.js";
import { createMcpApp } from "../mcp/http.js";
import { isSuspended, SUSPENDED_ERROR } from "../service-state.js";
import { startSpan, withSpan } from "../telemetry/trace.js";
import { calendar } from "../tours/calendar.js";
import { apiKeyAuth } from "./auth.js";
import { limitBodies } from "./body-limits.js";
import { type ApiErrorBody, errorHandler, invalidInput } from "./errors.js";
import { managedApiKeyRoutes } from "./managed-api-keys.js";
import { operationRouter } from "./operation-router.js";
import { renderInstancePage } from "./pages/instance.js";
import { apiRateLimit } from "./rate-limit.js";
import { eventStreamRoutes } from "./routes/events.js";
import { internalRoutes } from "./routes/internal.js";
import { systemRoutes } from "./routes/system.js";
import { WebhookEnvelope } from "./schemas.js";

export type Env = {
  Variables: {
    orgId: string;
    apiKeyId: string;
    requestId: string;
    scopes: ("read" | "write" | "admin")[];
    propertyIds: string[] | null;
    keyMonotonicExpiresAt: number | undefined;
    managedBodyHash: string;
  };
};

const validationHook: NonNullable<OpenAPIHonoOptions<Env>["defaultHook"]> = (result, c) => {
  if (result.success) return undefined;
  const body = invalidInput(
    result.target,
    result.error.issues,
    result.target === "param" ? Object.keys(c.req.param()) : undefined,
  ).body();
  if (c.req.path === "/v1/lines" || c.req.path.startsWith("/v1/lines/")) {
    const { details, ...error } = body.error;
    return c.json(
      {
        error: {
          ...error,
          requestId: c.get("requestId"),
          ...(details === undefined ? {} : { fields: details }),
        },
      },
      422,
    );
  }
  return c.json(body, 422);
};

function requestLogger(log: Logger): MiddlewareHandler<Env> {
  return async (c, next) => {
    const startedAt = performance.now();
    await next();
    log.info(
      {
        requestId: c.get("requestId"),
        method: c.req.method,
        path: c.req.path.startsWith("/retell/llm/")
          ? "/retell/llm/[redacted]"
          : c.req.path.startsWith("/calendar/")
            ? "/calendar/[redacted]"
            : c.req.path,
        status: c.res.status,
        durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
      },
      "request",
    );
  };
}

function requestSpan(): MiddlewareHandler<Env> {
  return async (c, next) => {
    const span = startSpan(
      "http.request",
      { "http.request.method": c.req.method },
      SpanKind.SERVER,
    );
    await withSpan(span, async () => {
      try {
        await next();
      } finally {
        span.setAttributes({
          "http.route": c.req.routePath,
          "http.response.status_code": c.res.status,
        });
      }
    });
  };
}

function suspendedGuard(config: Deps["config"]): MiddlewareHandler<Env> {
  return async (c, next) => {
    if (!isSuspended(config)) return next();
    const body: ApiErrorBody = { error: SUSPENDED_ERROR };
    return c.json(body, 503);
  };
}

export function createApp(
  deps: Deps,
  listener: "public" | "managed-private" = "public",
): OpenAPIHono<Env> {
  const app = new OpenAPIHono<Env>({ defaultHook: validationHook });
  const log = deps.log.child({ module: "http" });

  app.use(requestId());
  app.use(requestSpan());
  app.use(requestLogger(log));
  app.onError(errorHandler(log));
  app.notFound((c) => {
    const body: ApiErrorBody = { error: { code: "not_found", message: "route not found" } };
    return c.json(body, 404);
  });

  limitBodies(app);

  app.openAPIRegistry.registerComponent("securitySchemes", "ApiKey", {
    type: "http",
    scheme: "bearer",
  });
  app.openAPIRegistry.register("WebhookEnvelope", WebhookEnvelope);

  if (listener === "public") {
    const rateLimit = apiRateLimit(
      deps.config.API_RATE_LIMIT_REQUESTS,
      deps.config.API_RATE_LIMIT_WINDOW_SECONDS,
    );
    for (const path of ["/v1/*", "/mcp"]) {
      app.use(path, suspendedGuard(deps.config));
      app.use(path, apiKeyAuth(deps.db));
      app.use(path, rateLimit);
    }
  }

  const v1 = new OpenAPIHono<Env>();
  v1.use("*", suspendedGuard(deps.config));
  v1.use("*", apiKeyAuth(deps.db, listener));
  if (listener === "managed-private") {
    v1.use("*", async (c, next) => {
      if (c.req.method !== "GET" && c.req.method !== "HEAD") {
        const body = await c.req.raw.clone().arrayBuffer();
        c.set("managedBodyHash", createHash("sha256").update(Buffer.from(body)).digest("hex"));
      }
      await next();
    });
  }
  v1.route("/", operationRouter(deps, listener));
  if (listener === "managed-private") v1.route("/", managedApiKeyRoutes(deps));
  v1.route("/", eventStreamRoutes(deps));

  if (listener === "managed-private") {
    app.route("/v1", v1);
    return app;
  }

  app.get("/", (c) => c.html(renderInstancePage({ sourceUrl: deps.config?.SOURCE_URL })));
  app.get("/calendar/:token", async (c) => {
    const body = await calendar(deps.db, c.req.param("token"));
    if (body === null) return c.notFound();
    return c.body(body, 200, {
      "content-type": "text/calendar; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    });
  });
  app.route("/", systemRoutes(deps));
  if (deps.config.INTERNAL_API_TOKEN) app.route("/internal", internalRoutes(deps));
  app.route("/v1", v1);
  app.route(
    "/",
    createMcpApp({
      path: "/mcp",
      rateLimit: false,
      db: deps.db,
      config: deps.config,
      log: deps.log,
      services: { triage: deps.triage, metrics: deps.metrics, pmsRegistry: deps.pmsRegistry },
    }),
  );

  app.doc("/openapi.json", {
    openapi: "3.0.0",
    info: {
      title: "Tangerine API",
      version: "0.1.0",
      description:
        "Open-source voice AI for property management. Authenticate with `Authorization: Bearer <api key>`.",
    },
  });

  return app;
}
