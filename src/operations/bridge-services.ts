import type { ApiError } from "../http/errors.js";

export type BridgeDescriptor = {
  audience: string;
  path: string;
  unavailable: string;
  unsupported: string;
  keyRequired: string;
  timeoutMs?: number;
  errors: Readonly<
    Record<string, readonly [ConstructorParameters<typeof ApiError>[0], string, string]>
  >;
  mapMessage?: (code: string, message: unknown, fallback: string) => string;
};

export const notificationBridge: BridgeDescriptor = {
  audience: "tangerine-control-plane-notifications-v1",
  path: "/notifications",
  unavailable: "Notification service unavailable",
  unsupported: "Notifications are not supported here",
  keyRequired: "A service identity is required for notifications",
  timeoutMs: 25_000,
  errors: {
    "422:validation_failed": [422, "validation_error", "Invalid notification"],
    "409:conflict": [409, "conflict", "Notification delivery is uncertain"],
    "429:rate_limited": [429, "rate_limited", "Notification rate limit exceeded"],
  },
};

export const notificationRecipientBridge: BridgeDescriptor = {
  ...notificationBridge,
  path: "/notification-recipients",
};

export const lineBridge: BridgeDescriptor = {
  audience: "tangerine-control-plane-lines-v1",
  path: "/lines",
  unavailable: "Line service unavailable",
  unsupported: "Line setup is not supported here",
  keyRequired: "An API key is required for line setup",
  errors: {
    "400:invalid_request": [400, "invalid_request", "Invalid request"],
    "403:forbidden": [403, "forbidden", "Insufficient scope"],
    "404:not_found": [404, "not_found", "Line not found"],
    "409:conflict": [409, "conflict", "Line configuration or idempotency key conflict"],
    "422:validation_failed": [422, "validation_failed", "Invalid line revision"],
    "422:document_selection_unavailable": [
      422,
      "document_selection_unavailable",
      "Select documents shared with callers for this property",
    ],
    "429:rate_limited": [429, "rate_limited", "Rate limit exceeded"],
  },
};
export const reportBridge: BridgeDescriptor = {
  audience: "tangerine-control-plane-reports-v1",
  path: "/reports",
  unavailable: "Report service unavailable",
  unsupported:
    "Engineering reports are not supported here. Report issues at https://github.com/madebywelch/tangerine/issues",
  keyRequired: "An API key is required for engineering reports",
  errors: {
    "422:validation_failed": [422, "validation_error", "Invalid report"],
    "404:not_found": [404, "not_found", "Report not found"],
    "409:conflict": [409, "conflict", "Idempotency key was used for a different report"],
    "429:rate_limited": [429, "rate_limited", "Rate limit exceeded"],
  },
  mapMessage: (code, message, fallback) =>
    code === "422:validation_failed" &&
    message === "Remove API keys and bearer tokens from the report"
      ? message
      : fallback,
};
export const numberBridge: BridgeDescriptor = {
  audience: "tangerine-control-plane-numbers-v1",
  path: "/numbers",
  unavailable: "Number service unavailable",
  unsupported: "Number management is not supported here",
  keyRequired: "An API key is required for number management",
  errors: {
    "400:invalid_request": [400, "invalid_request", "Invalid request"],
    "403:forbidden": [403, "forbidden", "Number access denied"],
    "404:not_found": [404, "not_found", "Number operation not found"],
    "409:conflict": [409, "conflict", "Number operation conflict"],
    "429:rate_limited": [429, "rate_limited", "Rate limit exceeded"],
    ...Object.fromEntries(
      [
        "idempotency_conflict",
        "quote_used",
        "quote_expired",
        "number_limit",
        "number_protected",
        "number_locked",
        "property_not_found",
        "number_not_found",
        "last_number",
        "purchase_in_progress",
        "operation_in_progress",
        "quantity_drift",
        "subscription_unavailable",
        "settle_balance",
        "portal_drift",
        "agent_unavailable",
        "tax_unsupported",
      ].map((code) => [
        `409:${code}`,
        [409, code, "The number operation could not be completed"] as const,
      ]),
    ),
  },
};
