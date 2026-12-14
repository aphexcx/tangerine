import { Temporal } from "@js-temporal/polyfill";
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, or } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  calls,
  events,
  leads,
  notificationContacts,
  notificationDeliveries,
  notificationDigestActivation,
  notificationDigestRuns,
  notificationSettings,
  properties,
} from "../db/schema.js";
import { eventDetail } from "./project.js";

function localParts(time: Date, timezone: string): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(time);
  const get = (name: string) => parts.find((part) => part.type === name)?.value ?? "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
}

function previousDate(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

function nextDate(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

function html(text: string): string {
  return `<p>${text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\n", "<br>")}</p>`;
}

export async function createDueDigest(
  db: Db,
  now = new Date(),
  consoleBaseUrl = "",
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ property: properties, settings: notificationSettings })
      .from(properties)
      .leftJoin(notificationSettings, eq(notificationSettings.propertyId, properties.id));
    for (const { property, settings } of rows) {
      const local = localParts(now, property.timezone);
      if (!(settings?.digestEnabled ?? true)) continue;
      const [activation] = await tx
        .select()
        .from(notificationDigestActivation)
        .where(eq(notificationDigestActivation.propertyId, property.id));
      if (!activation)
        await tx
          .insert(notificationDigestActivation)
          .values({ propertyId: property.id, activatedAt: property.createdAt })
          .onConflictDoNothing();
      const [latest] = await tx
        .select()
        .from(notificationDigestRuns)
        .where(eq(notificationDigestRuns.propertyId, property.id))
        .orderBy(desc(notificationDigestRuns.localDate))
        .limit(1);
      const firstDue = latest
        ? nextDate(latest.localDate)
        : localParts(activation?.activatedAt ?? property.createdAt, property.timezone).date;
      const runDate =
        local.hour < (settings?.digestHour ?? 8) ? previousDate(local.date) : local.date;
      if (firstDue > runDate) continue;
      for (let skipped = firstDue; skipped < runDate; skipped = nextDate(skipped)) {
        await tx
          .insert(notificationDigestRuns)
          .values({ propertyId: property.id, localDate: skipped })
          .onConflictDoNothing();
      }
      const yesterday = previousDate(runDate);
      const midnight = Date.parse(`${yesterday}T00:00:00Z`);
      const cutoff = new Date(midnight - 36 * 60 * 60 * 1000);
      const end = new Date(midnight + 60 * 60 * 60 * 1000);
      const recent = await tx
        .select()
        .from(events)
        .where(
          and(
            eq(events.orgId, property.orgId),
            gte(events.createdAt, cutoff),
            lt(events.createdAt, end),
          ),
        );
      const details = [];
      for (const event of recent) {
        if (localParts(event.createdAt, property.timezone).date !== yesterday) continue;
        const item = await eventDetail(tx, event);
        if (item?.propertyId === property.id) details.push({ ...item, createdAt: event.createdAt });
      }
      const recentCalls = await tx
        .select({ startedAt: calls.startedAt })
        .from(calls)
        .where(
          and(
            eq(calls.orgId, property.orgId),
            eq(calls.propertyId, property.id),
            eq(calls.channel, "voice"),
            gte(calls.startedAt, cutoff),
            lt(calls.startedAt, end),
          ),
        );
      const callCount = recentCalls.filter(
        (call) => localParts(call.startedAt, property.timezone).date === yesterday,
      ).length;
      const scheduled = Temporal.PlainDate.from(runDate).toZonedDateTime({
        timeZone: property.timezone,
        plainTime: { hour: settings?.digestHour ?? 8 },
      });
      const asOf = new Date(scheduled.epochMilliseconds);
      const tourEvents = await tx
        .select()
        .from(events)
        .where(
          and(
            eq(events.orgId, property.orgId),
            inArray(events.type, [
              "tour.booked",
              "tour.rescheduled",
              "tour.cancelled",
              "tour.completed",
              "tour.updated",
            ]),
            lte(events.createdAt, asOf),
          ),
        )
        .orderBy(asc(events.seq));
      const latestTours = new Map<string, typeof events.$inferSelect>();
      for (const event of tourEvents) {
        if (event.data.propertyId === property.id && typeof event.data.tourId === "string")
          latestTours.set(event.data.tourId, event);
      }
      const todayTours: Array<{ startAt: Date; name: string; phone: string }> = [];
      for (const event of latestTours.values()) {
        const startAt = new Date(typeof event.data.startAt === "string" ? event.data.startAt : "");
        if (
          event.data.status !== "booked" ||
          Number.isNaN(startAt.getTime()) ||
          localParts(startAt, property.timezone).date !== runDate
        )
          continue;
        const [lead] = await tx
          .select()
          .from(leads)
          .where(
            and(
              eq(leads.id, typeof event.data.leadId === "string" ? event.data.leadId : ""),
              eq(leads.orgId, property.orgId),
              eq(leads.propertyId, property.id),
            ),
          );
        if (lead) todayTours.push({ startAt, name: lead.name, phone: lead.phone });
      }
      todayTours.sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
      const recipients = await tx
        .select()
        .from(notificationContacts)
        .where(
          and(
            eq(notificationContacts.orgId, property.orgId),
            or(
              eq(notificationContacts.propertyId, property.id),
              isNull(notificationContacts.propertyId),
            ),
            eq(notificationContacts.digest, true),
          ),
        );
      for (const recipient of recipients) {
        const selected = details.filter((item) => recipient.kinds.includes(item.kind));
        if (!selected.length && !callCount && !todayTours.length && (settings?.skipEmpty ?? true))
          continue;
        const counts = recipient.kinds.map(
          (kind) =>
            `${kind.replaceAll("_", " ")}: ${selected.filter((item) => item.kind === kind).length}`,
        );
        const lines = selected.map(
          (item) =>
            `${item.kind.replaceAll("_", " ")} at ${new Intl.DateTimeFormat("en-US", { timeZone: property.timezone, timeStyle: "short" }).format(item.createdAt)}: ${item.summary || "No summary"}\nCaller: ${item.name || "Not provided"}\nCallback: ${item.phone || "Not provided"}\nNext step: ${item.nextStep || "Not available"}`,
        );
        const link = consoleBaseUrl ? `\nConsole: ${consoleBaseUrl.replace(/\/$/, "")}` : "";
        const tourLines = todayTours.map(
          (tour) =>
            `${new Intl.DateTimeFormat("en-US", { timeZone: property.timezone, timeStyle: "short" }).format(tour.startAt)}: ${tour.name || "Name not provided"} (${tour.phone || "Callback not provided"})`,
        );
        const text = `${property.name} daily digest\nToday's tours (${runDate}):\n${tourLines.join("\n") || "None"}\n\nYesterday's activity (${yesterday}):\nCalls: ${callCount}\n${counts.join("\n")}\n\n${lines.join("\n\n")}${link}`;
        await tx
          .insert(notificationDeliveries)
          .values({
            orgId: property.orgId,
            propertyId: property.id,
            sourceKey: `digest:${property.id}:${yesterday}`,
            contactId: recipient.id,
            recipient: recipient.email,
            kind: "digest",
            subject: `Daily digest | ${property.name} | ${yesterday}`,
            text,
            html: html(text),
          })
          .onConflictDoNothing();
      }
      await tx
        .insert(notificationDigestRuns)
        .values({ propertyId: property.id, localDate: runDate })
        .onConflictDoNothing();
      return true;
    }
    return false;
  });
}
