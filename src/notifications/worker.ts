import { and, asc, eq, inArray, lte, ne, or, sql } from "drizzle-orm";
import {
  events,
  notificationConfirmationRequests,
  notificationContacts,
  notificationDeliveries,
  properties,
} from "../db/schema.js";
import type { Deps } from "../deps.js";
import {
  clearOldCallTimings,
  OPERATIONAL_DETAIL_RETENTION_MS,
  pruneExpiredIdempotencyKeys,
} from "../retention.js";
import { runLoop } from "../workers/loop.js";
import { createDueDigest } from "./digest.js";
import { eventDetail, projectNextEmergency, projectNextEvent, renderEvent } from "./project.js";
import { hostedRecipient, sendNotification, transportConfigured } from "./transport.js";

export async function processConfirmationRequest(
  deps: Pick<Deps, "db" | "config"> & Partial<Pick<Deps, "log">>,
  now = new Date(),
): Promise<boolean> {
  if (deps.config.SMTP_HOST && deps.config.SMTP_FROM) return false;
  const job = await deps.db.transaction(async (tx) => {
    const [candidate] = await tx
      .select({ job: notificationConfirmationRequests })
      .from(notificationConfirmationRequests)
      .innerJoin(
        notificationContacts,
        and(
          eq(notificationContacts.id, notificationConfirmationRequests.contactId),
          eq(notificationContacts.orgId, notificationConfirmationRequests.orgId),
          eq(notificationContacts.email, notificationConfirmationRequests.recipient),
        ),
      )
      .where(lte(notificationConfirmationRequests.nextAttemptAt, now))
      .orderBy(asc(notificationConfirmationRequests.createdAt))
      .limit(1);
    if (!candidate) return null;
    await tx
      .update(notificationConfirmationRequests)
      .set({ nextAttemptAt: new Date(now.getTime() + 60_000) })
      .where(eq(notificationConfirmationRequests.id, candidate.job.id));
    return candidate.job;
  });
  if (!job) return false;
  try {
    await hostedRecipient(deps.config, job.orgId, job.recipient, job.propertyName);
    await deps.db
      .delete(notificationConfirmationRequests)
      .where(eq(notificationConfirmationRequests.id, job.id));
  } catch {
    deps.log?.warn(
      { orgId: job.orgId, contactId: job.contactId },
      "Notification confirmation request unavailable; retrying",
    );
    await deps.db
      .update(notificationConfirmationRequests)
      .set({ nextAttemptAt: new Date(now.getTime() + 60_000) })
      .where(eq(notificationConfirmationRequests.id, job.id));
  }
  return true;
}

export async function clearOldDeliveryBodies(db: Deps["db"], now = new Date()): Promise<boolean> {
  const old = await db
    .select({ id: notificationDeliveries.id })
    .from(notificationDeliveries)
    .where(
      and(
        inArray(notificationDeliveries.status, [
          "sent",
          "failed",
          "unknown",
          "waiting_confirmation",
        ]),
        lte(
          notificationDeliveries.updatedAt,
          new Date(now.getTime() - OPERATIONAL_DETAIL_RETENTION_MS),
        ),
        or(ne(notificationDeliveries.text, ""), ne(notificationDeliveries.html, "")),
      ),
    )
    .limit(100);
  if (!old.length) return false;
  await db
    .update(notificationDeliveries)
    .set({ text: "", html: "", updatedAt: sql`${notificationDeliveries.updatedAt}` })
    .where(
      and(
        inArray(
          notificationDeliveries.id,
          old.map((row) => row.id),
        ),
        inArray(notificationDeliveries.status, [
          "sent",
          "failed",
          "unknown",
          "waiting_confirmation",
        ]),
        lte(
          notificationDeliveries.updatedAt,
          new Date(now.getTime() - OPERATIONAL_DETAIL_RETENTION_MS),
        ),
      ),
    );
  return true;
}

export async function processNotification(
  deps: Pick<Deps, "db" | "config">,
  now = new Date(),
  send: typeof sendNotification = sendNotification,
  emergencyOnly?: boolean,
): Promise<boolean> {
  const { db, config } = deps;
  let changed = false;
  const delivery = await db.transaction(async (tx) => {
    const [stale] = await tx
      .select()
      .from(notificationDeliveries)
      .where(
        and(
          eq(notificationDeliveries.status, "sending"),
          lte(notificationDeliveries.nextAttemptAt, now),
          emergencyOnly === undefined
            ? undefined
            : emergencyOnly
              ? eq(notificationDeliveries.kind, "emergency")
              : ne(notificationDeliveries.kind, "emergency"),
        ),
      )
      .limit(1);
    if (stale) {
      await tx
        .update(notificationDeliveries)
        .set({
          status: stale.transport === "bridge" ? "pending" : "unknown",
          lastError: "The sender stopped before the delivery outcome was recorded",
          nextAttemptAt: now,
          updatedAt: now,
        })
        .where(eq(notificationDeliveries.id, stale.id));
      changed = true;
      return null;
    }
    if (transportConfigured(config)) {
      const unconfigured = (
        await tx
          .select()
          .from(notificationDeliveries)
          .where(
            and(
              eq(notificationDeliveries.status, "not_configured"),
              emergencyOnly === undefined
                ? undefined
                : emergencyOnly
                  ? eq(notificationDeliveries.kind, "emergency")
                  : ne(notificationDeliveries.kind, "emergency"),
            ),
          )
      ).find((item) => transportConfigured(config, item.transport));
      if (unconfigured) {
        await tx
          .update(notificationDeliveries)
          .set({ status: "pending", nextAttemptAt: now })
          .where(eq(notificationDeliveries.id, unconfigured.id));
        changed = true;
      }
    }
    const [row] = await tx
      .select()
      .from(notificationDeliveries)
      .where(
        and(
          eq(notificationDeliveries.status, "pending"),
          lte(notificationDeliveries.nextAttemptAt, now),
          emergencyOnly === undefined
            ? undefined
            : emergencyOnly
              ? eq(notificationDeliveries.kind, "emergency")
              : ne(notificationDeliveries.kind, "emergency"),
        ),
      )
      .orderBy(
        sql`case when ${notificationDeliveries.kind} = 'emergency' then 0 else 1 end`,
        asc(notificationDeliveries.createdAt),
      )
      .limit(1);
    if (!row) return null;
    if (!transportConfigured(config, row.transport)) {
      await tx
        .update(notificationDeliveries)
        .set({ status: "not_configured", lastError: "Email transport is not configured" })
        .where(eq(notificationDeliveries.id, row.id));
      changed = true;
      return null;
    }
    const [property] = await tx
      .select()
      .from(properties)
      .where(and(eq(properties.id, row.propertyId), eq(properties.orgId, row.orgId)));
    if (!property) return null;
    const propertyName = row.propertyName ?? property.name;
    let content = { subject: row.subject, text: row.text, html: row.html };
    if (row.attempts === 0 && row.sourceKey.startsWith("event:")) {
      const [event] = await tx
        .select()
        .from(events)
        .where(and(eq(events.id, row.sourceKey.slice(6)), eq(events.orgId, row.orgId)));
      if (event) {
        const info = await eventDetail(tx, event);
        if (info?.pending) {
          await tx
            .update(notificationDeliveries)
            .set({ nextAttemptAt: new Date(now.getTime() + 30_000) })
            .where(eq(notificationDeliveries.id, row.id));
          return null;
        }
        if (info) content = renderEvent(info, property, event, config.CONSOLE_BASE_URL);
      }
    }
    await tx
      .update(notificationDeliveries)
      .set({
        ...content,
        propertyName,
        status: "sending",
        transport: row.transport ?? (config.SMTP_HOST && config.SMTP_FROM ? "smtp" : "bridge"),
        attempts: row.attempts + 1,
        nextAttemptAt: new Date(now.getTime() + 120_000),
      })
      .where(eq(notificationDeliveries.id, row.id));
    return {
      ...row,
      ...content,
      propertyName,
      transport:
        row.transport ??
        (config.SMTP_HOST && config.SMTP_FROM ? ("smtp" as const) : ("bridge" as const)),
      attempts: row.attempts + 1,
    };
  });
  if (!delivery) return changed;
  const result = await send(config, delivery, delivery.propertyName);
  const exhausted =
    result.state === "retry" && delivery.transport === "smtp" && delivery.attempts >= 8;
  await db
    .update(notificationDeliveries)
    .set({
      status: result.state === "retry" ? (exhausted ? "failed" : "pending") : result.state,
      lastError: result.error ?? null,
      nextAttemptAt: new Date(
        now.getTime() + Math.min(3_600_000, 5_000 * 2 ** Math.min(delivery.attempts - 1, 10)),
      ),
    })
    .where(
      and(eq(notificationDeliveries.id, delivery.id), eq(notificationDeliveries.status, "sending")),
    );
  return true;
}

export function startNotificationWorker(
  deps: Pick<Deps, "db" | "config" | "log">,
  options: { pollMs: number; signal: AbortSignal },
) {
  return Promise.all([
    runLoop({
      name: "notification-events",
      log: deps.log,
      ...options,
      tick: async () => {
        const emergency = await projectNextEmergency(deps.db, deps.config.CONSOLE_BASE_URL);
        const projected = await projectNextEvent(deps.db, deps.config.CONSOLE_BASE_URL);
        return emergency || projected ? "worked" : "idle";
      },
    }),
    runLoop({
      name: "notification-digests",
      log: deps.log,
      ...options,
      tick: async () =>
        (await createDueDigest(deps.db, new Date(), deps.config.CONSOLE_BASE_URL))
          ? "worked"
          : "idle",
    }),
    runLoop({
      name: "notification-deliveries",
      log: deps.log,
      ...options,
      tick: async () => {
        const now = new Date();
        const sent = await processNotification(deps, now, sendNotification, false);
        const cleared = await clearOldDeliveryBodies(deps.db, now);
        const timings = await clearOldCallTimings(deps.db, now);
        const pruned = await pruneExpiredIdempotencyKeys(deps.db, now);
        return sent || cleared || timings || pruned ? "worked" : "idle";
      },
    }),
    runLoop({
      name: "notification-confirmations",
      log: deps.log,
      ...options,
      tick: async () => ((await processConfirmationRequest(deps)) ? "worked" : "idle"),
    }),
    runLoop({
      name: "notification-emergencies",
      log: deps.log,
      ...options,
      tick: async () =>
        (await processNotification(deps, new Date(), sendNotification, true)) ? "worked" : "idle",
    }),
  ]);
}
