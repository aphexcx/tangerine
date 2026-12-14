import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Logger } from "../logger.js";

export type ApiErrorBody = {
  error: { code: string; message: string; details?: unknown };
};

export class ApiError extends HTTPException {
  readonly code: string;
  readonly details: unknown;
  constructor(
    status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 501 | 503,
    code: string,
    message: string,
    details?: unknown,
  ) {
    super(status, { message });
    this.code = code;
    this.details = details;
  }
  body(): ApiErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details === undefined ? {} : { details: this.details }),
      },
    };
  }
}

export class OperationNotAppliedError extends ApiError {}

export const notFound = (what: string) => new ApiError(404, "not_found", `${what} not found`);
export const unauthorized = (message = "missing or invalid API key") =>
  new ApiError(401, "unauthorized", message);
export const forbidden = (message = "forbidden") => new ApiError(403, "forbidden", message);
export const conflict = (message: string) => new ApiError(409, "conflict", message);
export const badRequest = (message: string, details?: unknown) =>
  new ApiError(400, "bad_request", message, details);
export function invalidInput(
  target: string,
  issues: readonly { path: readonly PropertyKey[] }[],
  declaredParams: readonly string[] = [],
): ApiError {
  let message = target === "json" ? "invalid request body" : `invalid ${target}`;
  if (target === "param") {
    const invalid = new Set(issues.map(({ path }) => path[0]));
    const names = [...new Set(declaredParams)].filter((name) => invalid.has(name)).sort();
    const label = names.length > 1 ? "invalid path parameters" : "invalid path parameter";
    message = names.length ? `${label}: ${names.join(", ")}` : label;
  }
  return new ApiError(422, "validation_error", message, issues);
}

const alreadySafe = new WeakSet<object>();

export function safeError(err: unknown): { name: string; code?: string; message: string } {
  if (typeof err === "object" && err !== null && alreadySafe.has(err)) {
    return err as { name: string; code?: string; message: string };
  }
  const name = err instanceof Error ? err.name : "Error";
  const cause = err instanceof Error && err.cause !== undefined ? err.cause : err;
  const code =
    typeof cause === "object" && cause !== null && "code" in cause
      ? String((cause as { code: unknown }).code)
      : undefined;
  const raw = err instanceof Error ? err.message : "";
  const statement = raw.split("\nparams:")[0] ?? "";
  const message = statement.startsWith("Failed query: ") ? statement : "internal error";
  const safe = { name, ...(code === undefined ? {} : { code }), message };
  alreadySafe.add(safe);
  return safe;
}

export function errorHandler(log: Logger) {
  return (err: Error, c: Context): Response => {
    if (err instanceof ApiError) {
      const body = err.body();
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
          err.status,
        );
      }
      return c.json(body, err.status);
    }
    if (err instanceof HTTPException) {
      const body: ApiErrorBody = { error: { code: "http_error", message: err.message } };
      if (c.req.path === "/v1/lines" || c.req.path.startsWith("/v1/lines/")) {
        return c.json(
          {
            error: {
              code: "invalid_request",
              message: "Invalid request",
              requestId: c.get("requestId"),
            },
          },
          400,
        );
      }
      return c.json(body, err.status);
    }
    log.error(
      {
        err: safeError(err),
        path: c.req.path.startsWith("/retell/llm/") ? "/retell/llm/[redacted]" : c.req.path,
      },
      "unhandled error",
    );
    const body: ApiErrorBody = { error: { code: "internal_error", message: "internal error" } };
    return c.json(body, 500);
  };
}
