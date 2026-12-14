import { and, asc, eq, gt, isNull, or, sql } from "drizzle-orm";
import type { Db, StorageDb } from "../db/client.js";
import {
  calls,
  type Event,
  events,
  leadEvents,
  leads,
  type NotificationKind,
  notificationContacts,
  notificationCursors,
  notificationDeliveries,
  notificationEventProjections,
  officeMessages,
  properties,
  residents,
  triages,
  workOrders,
} from "../db/schema.js";

type Detail = {
  propertyId: string;
  kind: NotificationKind;
  name: string;
  phone: string;
  summary: string;
  nextStep: string;
  pending?: boolean;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export async function eventDetail(db: StorageDb, event: Event): Promise<Detail | null> {
  const data = event.data;
  if (
    event.type === "tour.booked" ||
    event.type === "tour.rescheduled" ||
    event.type === "tour.cancelled"
  ) {
    const [property] = await db
      .select({ timezone: properties.timezone })
      .from(properties)
      .where(and(eq(properties.id, string(data.propertyId)), eq(properties.orgId, event.orgId)));
    const start = new Date(string(data.startAt));
    const time =
      property && !Number.isNaN(start.getTime())
        ? new Intl.DateTimeFormat("en-US", {
            dateStyle: "medium",
            timeStyle: "short",
            timeZone: property.timezone,
          }).format(start)
        : string(data.startAt);
    const [lead] = await db
      .select()
      .from(leads)
      .where(
        and(
          eq(leads.id, string(data.leadId)),
          eq(leads.orgId, event.orgId),
          eq(leads.propertyId, string(data.propertyId)),
        ),
      );
    return {
      propertyId: string(data.propertyId),
      kind:
        event.type === "tour.booked"
          ? "tour_booked"
          : event.type === "tour.rescheduled"
            ? "tour_moved"
            : "tour_cancelled",
      name: lead?.name ?? "",
      phone: lead?.phone ?? "",
      summary: `Tour ${event.type === "tour.cancelled" ? "cancelled for" : "scheduled for"} ${time}.`,
      nextStep: "Review the tour details.",
    };
  }
  if (event.type === "lead.created") {
    const [lead] = await db
      .select()
      .from(leads)
      .where(and(eq(leads.id, string(data.leadId)), eq(leads.orgId, event.orgId)));
    if (!lead)
      return {
        propertyId: string(data.propertyId),
        kind: "new_lead",
        name: "",
        phone: "",
        summary: "The lead is no longer available.",
        nextStep: "Review the event in the office.",
      };
    const [pending] = lead.createdCallId
      ? await db
          .select({ id: leadEvents.id })
          .from(leadEvents)
          .where(
            and(
              eq(leadEvents.leadId, lead.id),
              eq(leadEvents.callId, lead.createdCallId),
              eq(leadEvents.summaryPending, true),
            ),
          )
          .limit(1)
      : [];
    return {
      propertyId: lead.propertyId,
      kind: "new_lead",
      name: lead.name,
      phone: lead.phone,
      summary: lead.summary ?? "",
      nextStep: lead.nextStep ?? "",
      pending: !!pending,
    };
  }
  if (event.type === "office_message.created") {
    const [message] = await db
      .select()
      .from(officeMessages)
      .where(
        and(eq(officeMessages.id, string(data.messageId)), eq(officeMessages.orgId, event.orgId)),
      );
    if (!message)
      return {
        propertyId: string(data.propertyId),
        kind: "office_message",
        name: "",
        phone: "",
        summary: "The office message is no longer available.",
        nextStep: "Review the event in the office.",
      };
    const [resident] = message.residentId
      ? await db
          .select()
          .from(residents)
          .where(and(eq(residents.id, message.residentId), eq(residents.orgId, event.orgId)))
      : [];
    return {
      propertyId: message.propertyId,
      kind: "office_message",
      name: message.callerStatedName ?? resident?.name ?? "",
      phone: message.callerStatedCallback ?? "",
      summary: message.body,
      nextStep: "Follow up with the caller.",
    };
  }
  if (event.type === "work_order.created" || event.type === "work_order.updated") {
    const snapshot = record(data.workOrder);
    if (
      event.type === "work_order.updated" &&
      (snapshot.priority !== "emergency" ||
        !Array.isArray(data.changed) ||
        !data.changed.includes("priority"))
    )
      return null;
    const [order] = await db
      .select()
      .from(workOrders)
      .where(and(eq(workOrders.id, string(snapshot.id)), eq(workOrders.orgId, event.orgId)));
    if (!order)
      return {
        propertyId: string(snapshot.propertyId),
        kind: snapshot.priority === "emergency" ? "emergency" : "repair_request",
        name: "",
        phone: "",
        summary: string(snapshot.description),
        nextStep: "Review the request and follow up.",
      };
    const [call] = order.callId
      ? await db
          .select()
          .from(calls)
          .where(and(eq(calls.id, order.callId), eq(calls.orgId, event.orgId)))
      : [];
    const [triage] = order.triageId
      ? await db
          .select()
          .from(triages)
          .where(and(eq(triages.id, order.triageId), eq(triages.orgId, event.orgId)))
      : [];
    const [resident] = order.residentId
      ? await db
          .select()
          .from(residents)
          .where(and(eq(residents.id, order.residentId), eq(residents.orgId, event.orgId)))
      : [];
    const handoff = record(call?.handoffData);
    const description = string(snapshot.description) || order.description;
    return {
      propertyId: order.propertyId,
      kind: snapshot.priority === "emergency" ? "emergency" : "repair_request",
      name:
        description.match(/Unverified caller-stated name: ([^\n]+)/)?.[1] ?? resident?.name ?? "",
      phone:
        string(handoff.callbackNumber) ||
        (snapshot.priority === "emergency" ? "" : (call?.fromNumber ?? "")),
      summary: triage?.summary ?? description,
      nextStep: triage?.recommendedAction ?? "Review the request and follow up.",
      pending:
        snapshot.priority !== "emergency" &&
        !!call &&
        (call.status === "in_progress" ||
          call.triageStatus === "pending" ||
          call.triageStatus === "running"),
    };
  }
  return null;
}

const labels: Record<NotificationKind, string> = {
  new_lead: "New lead",
  office_message: "New office message",
  emergency: "Emergency",
  repair_request: "New repair request",
  tour_booked: "Tour booked",
  tour_moved: "Tour moved",
  tour_cancelled: "Tour cancelled",
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderEvent(
  info: Detail,
  property: { name: string; timezone: string },
  event: Event,
  consoleBaseUrl: string,
) {
  const time = new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: property.timezone,
  }).format(event.createdAt);
  const link = consoleBaseUrl ? `\nConsole: ${consoleBaseUrl.replace(/\/$/, "")}` : "";
  const text = `${labels[info.kind]}\nProperty: ${property.name}\nTime: ${time}\nCaller: ${info.name || "Not provided"}\nCallback: ${info.phone || "Not provided"}\nSummary: ${info.summary || "Not available"}\nNext step: ${info.nextStep || "Not available"}${link}`;
  return {
    subject: `${labels[info.kind]} | ${property.name}`,
    text,
    html: `<p>${escapeHtml(text).replaceAll("\n", "<br>")}</p>`,
  };
}

async function projectEvent(tx: StorageDb, event: Event, consoleBaseUrl: string) {
  const info = await eventDetail(tx, event);
  if (info) {
    const [property] = await tx
      .select()
      .from(properties)
      .where(and(eq(properties.id, info.propertyId), eq(properties.orgId, event.orgId)));
    if (property) {
      const recipients = await tx
        .select()
        .from(notificationContacts)
        .where(
          and(
            eq(notificationContacts.orgId, event.orgId),
            or(
              eq(notificationContacts.propertyId, property.id),
              isNull(notificationContacts.propertyId),
            ),
          ),
        );
      const content = renderEvent(info, property, event, consoleBaseUrl);
      for (const recipient of recipients.filter((item) => item.kinds.includes(info.kind))) {
        await tx
          .insert(notificationDeliveries)
          .values({
            orgId: event.orgId,
            propertyId: property.id,
            sourceKey: `event:${event.id}`,
            contactId: recipient.id,
            recipient: recipient.email,
            kind: info.kind,
            ...content,
          })
          .onConflictDoNothing();
      }
    }
  }
}

export async function projectNextEmergency(db: Db, consoleBaseUrl: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [candidate] = await tx
      .select({ event: events })
      .from(events)
      .leftJoin(notificationCursors, eq(notificationCursors.orgId, events.orgId))
      .leftJoin(notificationEventProjections, eq(notificationEventProjections.eventId, events.id))
      .where(
        and(
          gt(events.seq, sql`coalesce(${notificationCursors.seq}, 0)`),
          isNull(notificationEventProjections.eventId),
          sql`${events.type} in ('work_order.created', 'work_order.updated')`,
          sql`json_extract(${events.data}, '$.workOrder.priority') = 'emergency'`,
          sql`(${events.type} = 'work_order.created' or exists (select 1 from json_each(${events.data}, '$.changed') where value = 'priority'))`,
        ),
      )
      .orderBy(asc(events.createdAt), asc(events.seq))
      .limit(1);
    if (!candidate) return false;
    await projectEvent(tx, candidate.event, consoleBaseUrl);
    await tx.insert(notificationEventProjections).values({ eventId: candidate.event.id });
    return true;
  });
}

export async function projectNextEvent(db: Db, consoleBaseUrl: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [candidate] = await tx
      .select({ event: events })
      .from(events)
      .leftJoin(notificationCursors, eq(notificationCursors.orgId, events.orgId))
      .where(
        and(
          gt(events.seq, sql`coalesce(${notificationCursors.seq}, 0)`),
          sql`not exists (select 1 from events earlier where earlier.org_id = ${events.orgId} and earlier.seq > coalesce(${notificationCursors.seq}, 0) and earlier.seq < ${events.seq})`,
        ),
      )
      .orderBy(asc(events.createdAt), asc(events.orgId), asc(events.seq))
      .limit(1);
    if (!candidate) return false;
    const event = candidate.event;
    const [projected] = await tx
      .select()
      .from(notificationEventProjections)
      .where(eq(notificationEventProjections.eventId, event.id));
    if (!projected) await projectEvent(tx, event, consoleBaseUrl);
    else
      await tx
        .delete(notificationEventProjections)
        .where(eq(notificationEventProjections.eventId, event.id));
    await tx
      .insert(notificationCursors)
      .values({ orgId: event.orgId, seq: event.seq })
      .onConflictDoUpdate({ target: notificationCursors.orgId, set: { seq: event.seq } });
    return true;
  });
}
