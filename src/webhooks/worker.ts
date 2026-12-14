import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { and, asc, eq, lte } from "drizzle-orm";
import { type WebhookDelivery, webhookDeliveries, webhookEndpoints } from "../db/schema.js";
import type { Deps } from "../deps.js";
import { startSpan, withSpan } from "../telemetry/trace.js";
import { recordUsage } from "../telemetry/usage.js";
import { runLoop } from "../workers/loop.js";
import { deliver, nextAttemptAt } from "./dispatch.js";

export const LEASE_MS = 60_000;

export type WebhookWorkerDeps = Pick<Deps, "db" | "log" | "metrics">;

type Claimed = { delivery: WebhookDelivery; endpoint: { id: string; url: string; secret: string } };

export async function processOneDelivery(
  deps: WebhookWorkerDeps,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const claimed = await claimOne(deps);
  if (!claimed) return false;
  const { delivery, endpoint } = claimed;
  const log = deps.log.child({
    deliveryId: delivery.id,
    endpointId: endpoint.id,
    orgId: delivery.orgId,
    eventType: delivery.eventType,
    attempt: delivery.attempts,
  });

  const span = startSpan(
    "webhook.deliver",
    { event_type: delivery.eventType, attempt: delivery.attempts },
    SpanKind.PRODUCER,
  );
  const outcome = await withSpan(span, () =>
    deliver(
      endpoint,
      {
        id: delivery.id,
        eventType: delivery.eventType,
        payload: delivery.payload,
        createdAt: delivery.createdAt,
      },
      fetchImpl,
      Math.floor(Date.now() / 1000),
    ),
  );
  if (!outcome.ok) span.setStatus({ code: SpanStatusCode.ERROR });
  const failure = outcome.ok ? null : outcome;
  const retryAt = nextAttemptAt(delivery.attempts, new Date());
  const result = failure === null ? "delivered" : retryAt ? "retry" : "failed";

  if (outcome.ok) {
    await deps.db
      .update(webhookDeliveries)
      .set({
        status: "delivered",
        deliveredAt: new Date(),
        lastStatusCode: outcome.ok ? outcome.statusCode : null,
      })
      .where(eq(webhookDeliveries.id, delivery.id));
  } else if (retryAt) {
    await deps.db
      .update(webhookDeliveries)
      .set({
        nextAttemptAt: retryAt,
        lastError: failure?.error ?? null,
        lastStatusCode: failure?.statusCode ?? null,
      })
      .where(eq(webhookDeliveries.id, delivery.id));
  } else {
    await deps.db
      .update(webhookDeliveries)
      .set({
        status: "failed",
        lastError: failure?.error ?? null,
        lastStatusCode: failure?.statusCode ?? null,
      })
      .where(eq(webhookDeliveries.id, delivery.id));
  }

  deps.metrics.webhookDeliveries.add(1, { outcome: result });
  recordUsage("tangerine.webhook.delivery", {
    outcome: result,
    attempt: delivery.attempts,
    event_type: delivery.eventType,
  });
  if (result === "delivered") {
    log.info(
      { from: "pending", to: "delivered", statusCode: outcome.ok ? outcome.statusCode : null },
      "webhook delivered",
    );
  } else if (result === "retry") {
    log.warn(
      {
        from: "pending",
        to: "pending",
        error: failure?.error ?? null,
        statusCode: failure?.statusCode ?? null,
        retryAt,
      },
      "webhook delivery failed, will retry",
    );
  } else {
    log.error(
      {
        from: "pending",
        to: "failed",
        error: failure?.error ?? null,
        statusCode: failure?.statusCode ?? null,
      },
      "webhook delivery exhausted",
    );
  }
  return true;
}

async function claimOne(deps: WebhookWorkerDeps): Promise<Claimed | null> {
  return deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        delivery: webhookDeliveries,
        endpoint: {
          id: webhookEndpoints.id,
          url: webhookEndpoints.url,
          secret: webhookEndpoints.secret,
        },
      })
      .from(webhookDeliveries)
      .innerJoin(webhookEndpoints, eq(webhookEndpoints.id, webhookDeliveries.endpointId))
      .where(
        and(
          eq(webhookDeliveries.status, "pending"),
          lte(webhookDeliveries.nextAttemptAt, new Date()),
          eq(webhookEndpoints.active, true),
        ),
      )
      .orderBy(asc(webhookDeliveries.nextAttemptAt))
      .limit(1);
    if (!row) return null;
    const [leased] = await tx
      .update(webhookDeliveries)
      .set({
        attempts: row.delivery.attempts + 1,
        nextAttemptAt: new Date(Date.now() + LEASE_MS),
      })
      .where(eq(webhookDeliveries.id, row.delivery.id))
      .returning();
    if (!leased) throw new Error("lease update returned no row");
    return { delivery: leased, endpoint: row.endpoint };
  });
}

export function startWebhookWorker(
  deps: WebhookWorkerDeps,
  opts: { pollMs: number; signal: AbortSignal; fetchImpl?: typeof fetch },
): Promise<void> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  return runLoop({
    name: "webhook-delivery",
    log: deps.log,
    pollMs: opts.pollMs,
    signal: opts.signal,
    tick: async () => ((await processOneDelivery(deps, fetchImpl)) ? "worked" : "idle"),
  });
}
