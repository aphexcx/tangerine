import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  AuthenticationError,
  BadRequestError,
  InternalServerError,
  PermissionDeniedError,
  RateLimitError,
  UnprocessableEntityError,
} from "@anthropic-ai/sdk";
import type { LlmTurnErrorKind } from "../telemetry/catalog.js";
import { ModelApiError } from "./providers.js";

export function llmTurnErrorKind(err: unknown): LlmTurnErrorKind {
  if (err instanceof APIUserAbortError || (err instanceof Error && err.name === "AbortError")) {
    return "aborted";
  }
  if (err instanceof ModelApiError) {
    if (err.status === null) return "network";
    if (err.status === 408) return "timeout";
    if (err.status === 429) return "rate_limited";
    if (err.status === 401 || err.status === 403) return "auth";
    if (err.status === 400 || err.status === 422) return "invalid_request";
    if (err.status === 529) return "overloaded";
    return "other";
  }
  if (err instanceof APIConnectionTimeoutError) return "timeout";
  if (err instanceof APIConnectionError) return "network";
  if (err instanceof RateLimitError) return "rate_limited";
  if (err instanceof AuthenticationError || err instanceof PermissionDeniedError) return "auth";
  if (err instanceof BadRequestError || err instanceof UnprocessableEntityError) {
    return "invalid_request";
  }
  if (err instanceof InternalServerError) {
    return err.status === 529 || err.type === "overloaded_error" ? "overloaded" : "other";
  }
  if (err instanceof APIError && err.type === "timeout_error") return "timeout";
  return "other";
}
