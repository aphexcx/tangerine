import { createHash, createHmac, randomBytes } from "node:crypto";
import type { Config } from "../config.js";
import { ApiError, OperationNotAppliedError } from "../http/errors.js";
import type { BridgeDescriptor } from "./bridge-services.js";
import type { Actor } from "./types.js";

export function bridgeConfigured(config: Config): boolean {
  try {
    const url = new URL(config.CONTROL_PLANE_BRIDGE_URL);
    const [id, secret, extra] = config.CONTROL_PLANE_BRIDGE_CREDENTIAL.split(".");
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id ?? "") &&
      /^[A-Za-z0-9_-]{43}$/.test(secret ?? "") &&
      !extra &&
      Buffer.from(secret ?? "", "base64url").length === 32
    );
  } catch {
    return false;
  }
}

export async function bridgeRequest(
  config: Config,
  actor: Actor,
  options: {
    method: "GET" | "PUT" | "POST";
    suffix: string;
    body?: unknown;
    idempotencyKey?: string;
    requestId: string;
    bridge: BridgeDescriptor;
  },
): Promise<unknown> {
  if (!bridgeConfigured(config))
    throw new OperationNotAppliedError(501, "not_supported_here", options.bridge.unsupported);
  if (!actor.keyId)
    throw new OperationNotAppliedError(403, "scope_denied", options.bridge.keyRequired);
  const [id, secret] = config.CONTROL_PLANE_BRIDGE_CREDENTIAL.split(".") as [string, string];
  const base = new URL(config.CONTROL_PLANE_BRIDGE_URL);
  base.pathname = base.pathname.replace(/\/lines\/?$/, "").replace(/\/$/, "") + options.bridge.path;
  const url = new URL(`${base.toString().replace(/\/$/, "")}${options.suffix}`);
  const body = options.body === undefined ? "" : JSON.stringify(options.body);
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    aud: options.bridge.audience,
    iat: now,
    exp: now + 30,
    jti: randomBytes(24).toString("base64url"),
    method: options.method,
    path: `${url.pathname}${url.search}`,
    bodySha256: createHash("sha256").update(body).digest("hex"),
    idempotencyKey: options.idempotencyKey ?? null,
    keyId: actor.keyId,
    orgId: actor.orgId,
    scopes: actor.scopes,
    propertyIds: actor.propertyIds,
    requestId: options.requestId,
  };
  const encoded = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signed = `v1.${id}.${encoded}`;
  const assertion = `${signed}.${createHmac("sha256", Buffer.from(secret, "base64url")).update(signed).digest("base64url")}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method,
      headers: {
        "x-cell-assertion": assertion,
        ...(options.idempotencyKey ? { "idempotency-key": options.idempotencyKey } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(options.bridge.timeoutMs ?? 5000),
    });
  } catch {
    throw new ApiError(503, "unavailable", options.bridge.unavailable);
  }
  let result: unknown;
  try {
    result = await response.json();
  } catch {
    throw new ApiError(503, "unavailable", options.bridge.unavailable);
  }
  if (!response.ok) {
    const error = (result as { error?: { code?: unknown; message?: unknown } })?.error;
    const key = `${response.status}:${String(error?.code)}`;
    const mapped = options.bridge.errors[key];
    if (mapped) {
      const message = options.bridge.mapMessage?.(key, error?.message, mapped[2]) ?? mapped[2];
      throw new ApiError(mapped[0], mapped[1], message);
    }
    throw new ApiError(503, "unavailable", options.bridge.unavailable);
  }
  return result;
}
