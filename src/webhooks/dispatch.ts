import type { WebhookEventType } from "../db/schema.js";
import { signPayload } from "./sign.js";

export const BACKOFF_SECONDS: readonly number[] = [30, 60, 300, 900, 3600, 10800, 21600];
export const MAX_ATTEMPTS = BACKOFF_SECONDS.length + 1;

export const DELIVERY_TIMEOUT_MS = 10_000;

export function nextAttemptAt(attempts: number, now: Date): Date | null {
  if (attempts >= MAX_ATTEMPTS) return null;
  const seconds = BACKOFF_SECONDS[Math.max(attempts - 1, 0)];
  if (seconds === undefined) return null;
  return new Date(now.getTime() + seconds * 1000);
}

export type DeliveryOutcome =
  | { ok: true; statusCode: number }
  | { ok: false; statusCode: number | null; error: string };

export type DeliveryEndpoint = { url: string; secret: string };

export type DeliveryEvent = {
  id: string;
  eventType: WebhookEventType;
  payload: Record<string, unknown>;
  createdAt: Date;
};

export async function deliver(
  endpoint: DeliveryEndpoint,
  delivery: DeliveryEvent,
  fetchImpl: typeof fetch,
  nowSeconds: number,
): Promise<DeliveryOutcome> {
  const body = JSON.stringify({
    id: delivery.id,
    type: delivery.eventType,
    createdAt: delivery.createdAt.toISOString(),
    data: delivery.payload,
  });
  const headers = {
    "Content-Type": "application/json",
    "X-Tangerine-Signature": signPayload(endpoint.secret, body, nowSeconds),
    "X-Tangerine-Event": delivery.eventType,
    "X-Tangerine-Delivery": delivery.id,
  };
  try {
    const res = await fetchImpl(endpoint.url, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => undefined);
    if (res.status >= 200 && res.status < 300) return { ok: true, statusCode: res.status };
    return { ok: false, statusCode: res.status, error: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, statusCode: null, error: errorMessage(err) };
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const cause = err.cause instanceof Error ? `: ${err.cause.message}` : "";
    return `${err.name}: ${err.message}${cause}`;
  }
  return String(err);
}
