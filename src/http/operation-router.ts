import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Deps } from "../deps.js";
import { bridgeConfigured } from "../operations/control-plane-bridge.js";
import { OPERATIONS } from "../operations/registry.js";
import { runOperation, unhonoredKeyRefusal } from "../operations/run.js";
import type { Operation } from "../operations/types.js";
import type { Env } from "./app.js";
import { invalidInput } from "./errors.js";
import { managedPmsWrites, managedWrite, withManagedWriteDeadline } from "./managed-write.js";
import { ErrorBody, errors as errorResponses, jsonBody, jsonContent, security } from "./schemas.js";

function parsePiece<T>(
  schema: z.ZodType<T> | undefined,
  value: unknown,
  target: string,
  declaredParams?: readonly string[],
): Partial<T> {
  if (!schema) return {};
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw invalidInput(target, parsed.error.issues, declaredParams);
  }
  return parsed.data as Partial<T>;
}

type ErrorCode = 400 | 401 | 403 | 404 | 409 | 422 | 429 | 501 | 503;

function responsesFor(op: Operation): Record<number, unknown> {
  const http = op.http;
  if (!http) return {};
  const responses: Record<number, unknown> = {
    [http.status]: http.empty
      ? { description: http.description ?? op.summary }
      : jsonContent(op.output ?? ErrorBody, http.description ?? op.summary),
  };
  const codes = [...(http.errors ?? []), ...(op.notIdempotent ? [400] : [])].filter(
    (code): code is ErrorCode => [400, 401, 403, 404, 409, 422, 429, 501, 503].includes(code),
  );
  Object.assign(responses, errorResponses(...codes));
  return responses;
}

export function operationRouter(
  deps: Deps,
  listener: "public" | "managed-private" = "public",
): OpenAPIHono<Env> {
  const router = new OpenAPIHono<Env>();
  const mount = router.openapi as unknown as (route: unknown, handler: unknown) => void;

  for (const op of OPERATIONS) {
    const http = op.http;
    if (!http) continue;

    if (op.id.startsWith("lines.") && !bridgeConfigured(deps.config)) {
      router.on(http.method.toUpperCase(), http.path.replace(/\{([^}]+)\}/g, ":$1"), (c) =>
        c.json(
          {
            error: {
              code: "not_supported_here",
              message: "Line setup is not supported here",
              requestId: c.get("requestId"),
            },
          },
          501,
        ),
      );
      continue;
    }

    const refusal = unhonoredKeyRefusal(op);
    if (refusal) {
      router.on(
        http.method.toUpperCase(),
        http.path.replace(/\{([^}]+)\}/g, ":$1"),
        async (c, next) => {
          if (c.req.header("idempotency-key") === undefined) return next();
          return c.json(
            {
              error: {
                code: refusal.code,
                message: refusal.message,
                requestId: c.get("requestId"),
              },
            },
            400,
          );
        },
      );
    }

    if (op.idempotencyKey === "required") {
      router.use(http.path.replace(/\{([^}]+)\}/g, ":$1"), async (c, next) => {
        if (!/^[\x21-\x7e]{1,128}$/.test(c.req.header("idempotency-key") ?? "")) {
          return c.json(
            {
              error: {
                code: "invalid_idempotency_key",
                message: "A valid Idempotency-Key is required",
                requestId: c.get("requestId"),
              },
            },
            400,
          );
        }
        return next();
      });
    }

    mount(
      createRoute({
        method: http.method,
        path: http.path,
        tags: http.tags,
        ...(http.summary ? { summary: http.summary } : {}),
        security,
        request: {
          ...(op.idempotencyKey === "required"
            ? { headers: z.object({ "idempotency-key": z.string().min(1).max(128) }).passthrough() }
            : op.idempotencyKey === "optional"
              ? {
                  headers: z.object({ "idempotency-key": z.string().optional() }).passthrough(),
                }
              : {}),
          ...(http.params ? { params: http.params } : {}),
          ...(http.query ? { query: http.query } : {}),
          ...(http.body
            ? {
                body: {
                  ...jsonBody(http.body),
                  required: !http.bodyOptional,
                } as ReturnType<typeof jsonBody>,
              }
            : {}),
        },
        responses: responsesFor(op) as never,
      }),
      async (c: Context<Env>) => {
        const deadline =
          listener === "managed-private" && op.risk !== "read"
            ? await managedWrite(c, deps, op)
            : undefined;
        const pathParams = c.req.param();
        const params = parsePiece(http.params, pathParams, "param", Object.keys(pathParams));
        const query = parsePiece(http.query, c.req.query(), "query");
        const raw = http.body ? await c.req.json().catch(() => undefined) : undefined;
        const body = http.body
          ? parsePiece(http.body, http.bodyOptional ? (raw ?? {}) : raw, "json")
          : {};
        const result = await withManagedWriteDeadline(deadline, () =>
          runOperation(
            op,
            { ...params, ...query, ...body },
            {
              db: deps.db,
              config: deps.config,
              log: deps.log,
              services: {
                triage: deps.triage,
                metrics: deps.metrics,
                pmsRegistry: deps.pmsRegistry,
              },
              actor: {
                surface: "http",
                orgId: c.get("orgId"),
                keyId: c.get("apiKeyId"),
                scopes: c.get("scopes"),
                propertyIds: c.get("propertyIds"),
                requestId: c.get("requestId"),
                ip: c.req.header("x-forwarded-for") ?? undefined,
              },
              requestId: c.get("requestId"),
              idempotencyKey: c.req.header("idempotency-key") ?? undefined,
              dryRun: c.req.query("dry_run") === "true",
            },
          ),
        );
        if (
          listener === "managed-private" &&
          (managedPmsWrites.has(op.id) || op.id === "pms.get" || op.id === "pms.list") &&
          result.body &&
          typeof result.body === "object"
        ) {
          const body = result.body as Record<string, unknown>;
          if (Array.isArray(body.items)) {
            body.items = body.items.map((item: Record<string, unknown>) => ({
              ...item,
              credentialHint: null,
            }));
          } else if ("credentialHint" in body) {
            body.credentialHint = null;
          }
        }
        if (result.body === null) return c.body(null, http.status as 204);
        return c.body(JSON.stringify(result.body), result.status as 201, {
          "content-type": "application/json; charset=UTF-8",
        });
      },
    );
  }

  return router;
}
