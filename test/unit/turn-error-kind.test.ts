import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  AuthenticationError,
  BadRequestError,
  ConflictError,
  InternalServerError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  UnprocessableEntityError,
} from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { llmTurnErrorKind } from "../../src/agent/errors.js";
import { ModelApiError } from "../../src/agent/providers.js";
import { LLM_TURN_ERROR_KINDS } from "../../src/telemetry/catalog.js";

const cases: Array<{ what: string; error: unknown; kind: string }> = [
  { what: "an OpenAI rate limit", error: new ModelApiError(429, "failed"), kind: "rate_limited" },
  { what: "an OpenAI auth error", error: new ModelApiError(401, "failed"), kind: "auth" },
  { what: "an aborted request", error: new APIUserAbortError(), kind: "aborted" },
  {
    what: "an abort error from elsewhere",
    error: named(new Error("stop"), "AbortError"),
    kind: "aborted",
  },
  { what: "a request timeout", error: new APIConnectionTimeoutError(), kind: "timeout" },
  {
    what: "a 408 with the timeout type",
    error: new APIError(408, undefined, "t", undefined, "timeout_error"),
    kind: "timeout",
  },
  {
    what: "a connection failure",
    error: new APIConnectionError({ message: "reset" }),
    kind: "network",
  },
  {
    what: "a 429",
    error: new RateLimitError(429, undefined, "slow down", new Headers()),
    kind: "rate_limited",
  },
  {
    what: "a 401",
    error: new AuthenticationError(401, undefined, "bad key", new Headers()),
    kind: "auth",
  },
  {
    what: "a 403",
    error: new PermissionDeniedError(403, undefined, "no", new Headers()),
    kind: "auth",
  },
  {
    what: "a 400",
    error: new BadRequestError(400, undefined, "bad", new Headers()),
    kind: "invalid_request",
  },
  {
    what: "a 422",
    error: new UnprocessableEntityError(422, undefined, "bad", new Headers()),
    kind: "invalid_request",
  },
  {
    what: "a 529",
    error: new InternalServerError(529, undefined, "overloaded", new Headers(), "overloaded_error"),
    kind: "overloaded",
  },
  {
    what: "a 500",
    error: new InternalServerError(500, undefined, "boom", new Headers()),
    kind: "other",
  },
  { what: "a plain error", error: new Error("upstream 529"), kind: "other" },
  { what: "something that is not an error", error: "boom", kind: "other" },
];

function named(error: Error, name: string): Error {
  error.name = name;
  return error;
}

describe("llmTurnErrorKind", () => {
  it.each(cases)("maps $what to $kind", ({ error, kind }) => {
    expect(llmTurnErrorKind(error)).toBe(kind);
  });

  it("covers every kind the catalog declares, and invents none", () => {
    const produced = new Set(cases.map((entry) => entry.kind));
    expect([...produced].sort()).toEqual([...LLM_TURN_ERROR_KINDS].sort());
  });

  it("puts an SDK error class it has no bucket for under other, so it adds no new series", () => {
    const unbucketed = [
      new NotFoundError(404, undefined, "missing", new Headers()),
      new ConflictError(409, undefined, "conflict", new Headers()),
    ];
    expect(unbucketed.map((error) => llmTurnErrorKind(error))).toEqual(["other", "other"]);
  });
});
