import { Temporal } from "@js-temporal/polyfill";
import { and, eq, gte, lte, ne } from "drizzle-orm";
import type { StorageDb } from "../db/client.js";
import { leadEvents, leads, listings, type properties, tourSettings, tours } from "../db/schema.js";
import { ApiError, conflict, notFound } from "../http/errors.js";
import { emitLead } from "../leads/store.js";
import { getFacts } from "../listings/search.js";
import { enqueueWebhookEvent } from "../webhooks/enqueue.js";
import { computeSlots, Schedule } from "./schedule.js";

export type Tour = typeof tours.$inferSelect;
export const serializeTour = (tour: Tour) => ({
  ...tour,
  startAt: tour.startAt.toISOString(),
  endAt: tour.endAt.toISOString(),
  createdAt: tour.createdAt.toISOString(),
  updatedAt: tour.updatedAt.toISOString(),
});

export async function slots(
  db: StorageDb,
  property: typeof properties.$inferSelect,
  from: string,
  through: string,
  now = new Date(),
  excludeId?: string,
  timeRange?: { earliest?: string | null | undefined; latest?: string | null | undefined },
) {
  if (timeRange?.earliest && timeRange.latest && timeRange.earliest > timeRange.latest)
    throw new ApiError(422, "validation_error", "earliest must not be later than latest");
  const [row] = await db
    .select()
    .from(tourSettings)
    .where(eq(tourSettings.propertyId, property.id));
  if (!row) return { configured: false, slots: [], meetingInstructions: null };
  const schedule = Schedule.parse(row.data);
  const facts = await getFacts(db, property.id);
  const start = Temporal.PlainDate.from(from);
  const end = Temporal.PlainDate.from(through);
  if (Temporal.PlainDate.compare(start, end) > 0 || start.until(end).days > 30)
    throw conflict("Invalid date range");
  const lower = new Date(
    start.subtract({ days: 2 }).toZonedDateTime({ timeZone: property.timezone }).epochMilliseconds,
  );
  const upper = new Date(
    end.add({ days: 3 }).toZonedDateTime({ timeZone: property.timezone }).epochMilliseconds,
  );
  const booked = await db
    .select()
    .from(tours)
    .where(
      and(
        eq(tours.propertyId, property.id),
        eq(tours.status, "booked"),
        gte(tours.startAt, lower),
        lte(tours.startAt, upper),
        excludeId ? ne(tours.id, excludeId) : undefined,
      ),
    );
  return {
    configured: schedule.enabled,
    slots: computeSlots({
      schedule,
      timezone: property.timezone,
      from,
      through,
      propertyClosures: facts.facts?.officeHours?.closures ?? [],
      bookings: booked,
      now,
    }).filter((slot) => {
      const local = Temporal.Instant.from(slot.start)
        .toZonedDateTimeISO(property.timezone)
        .toPlainTime()
        .toString()
        .slice(0, 5);
      return (
        (!timeRange?.earliest || local >= timeRange.earliest) &&
        (!timeRange?.latest || local <= timeRange.latest)
      );
    }),
    meetingInstructions: schedule.meetingInstructions,
  };
}

async function validateSlot(
  db: StorageDb,
  property: typeof properties.$inferSelect,
  startAt: Date,
  guide: string | null,
  excludeId?: string,
) {
  const [settings] = await db
    .select()
    .from(tourSettings)
    .where(eq(tourSettings.propertyId, property.id));
  if (!settings) throw conflict("Tours are not configured");
  const schedule = Schedule.parse(settings.data);
  if (guide !== null && !schedule.guides.includes(guide))
    throw conflict("Guide is not configured for this property");
  const date = Temporal.Instant.fromEpochMilliseconds(startAt.getTime())
    .toZonedDateTimeISO(property.timezone)
    .toPlainDate()
    .toString();
  const available = await slots(db, property, date, date, new Date(), excludeId);
  const selected = available.slots.find((slot) => slot.start === startAt.toISOString());
  if (!selected) throw conflict("The requested tour time is unavailable");
  return new Date(selected.end);
}

async function record(
  db: StorageDb,
  tour: Tour,
  event: "tour.booked" | "tour.rescheduled" | "tour.cancelled" | "tour.completed" | "tour.updated",
  callId: string | null,
) {
  await db.insert(leadEvents).values({
    leadId: tour.leadId,
    kind: "tour",
    tourCallId: callId,
    body: `${event === "tour.rescheduled" ? "moved" : tour.status}: ${tour.startAt.toISOString()}`,
  });
  await enqueueWebhookEvent(db, tour.orgId, event, {
    tourId: tour.id,
    propertyId: tour.propertyId,
    leadId: tour.leadId,
    status: tour.status,
    startAt: tour.startAt.toISOString(),
  });
}

export async function bookTour(
  db: StorageDb,
  input: {
    property: typeof properties.$inferSelect;
    leadId: string;
    listingId: string | null;
    startAt: Date;
    guide: string | null;
    notes: string | null;
    sourceCallId: string | null;
    createdBy: string;
  },
) {
  const { property } = input;
  const [lead] = await db
    .select()
    .from(leads)
    .where(
      and(
        eq(leads.id, input.leadId),
        eq(leads.propertyId, property.id),
        eq(leads.orgId, property.orgId),
      ),
    );
  if (!lead) throw notFound("lead");
  if (input.listingId) {
    const [listing] = await db
      .select({ id: listings.id })
      .from(listings)
      .where(and(eq(listings.id, input.listingId), eq(listings.propertyId, property.id)));
    if (!listing) throw notFound("listing");
  }
  const endAt = await validateSlot(db, property, input.startAt, input.guide);
  const [tour] = await db
    .insert(tours)
    .values({
      orgId: property.orgId,
      propertyId: property.id,
      leadId: lead.id,
      listingId: input.listingId,
      startAt: input.startAt,
      endAt,
      timezone: property.timezone,
      guide: input.guide,
      notes: input.notes,
      sourceCallId: input.sourceCallId,
      createdBy: input.createdBy,
    })
    .returning();
  if (!tour) throw new Error("Tour creation failed");
  const now = new Date();
  const status = lead.status === "new" || lead.status === "contacted" ? "tour_booked" : lead.status;
  const [updated] = await db
    .update(leads)
    .set({ status, lastActivityAt: now })
    .where(eq(leads.id, lead.id))
    .returning();
  if (!updated) throw new Error("Lead unavailable");
  if (status !== lead.status)
    await db.insert(leadEvents).values({ leadId: lead.id, kind: "status", status });
  await emitLead(db, updated, "lead.updated");
  await record(db, tour, "tour.booked", input.sourceCallId);
  return tour;
}

export async function changeTour(
  db: StorageDb,
  property: typeof properties.$inferSelect,
  current: Tour,
  changes: {
    startAt?: Date | undefined;
    status?: Tour["status"] | undefined;
    guide?: string | null | undefined;
    notes?: string | null | undefined;
  },
  callId: string | null = null,
) {
  if (current.status !== "booked") throw conflict("Only booked tours can be changed");
  if (
    (changes.startAt === undefined || changes.startAt.getTime() === current.startAt.getTime()) &&
    (changes.status === undefined || changes.status === current.status) &&
    (changes.guide === undefined || changes.guide === current.guide) &&
    (changes.notes === undefined || changes.notes === current.notes)
  )
    return current;
  const guide = changes.guide === undefined ? current.guide : changes.guide;
  const moved =
    changes.startAt !== undefined && changes.startAt.getTime() !== current.startAt.getTime();
  const endAt =
    moved && changes.startAt
      ? await validateSlot(db, property, changes.startAt, guide, current.id)
      : current.endAt;
  if (!moved && changes.guide !== undefined && guide !== null) {
    const [settings] = await db
      .select()
      .from(tourSettings)
      .where(eq(tourSettings.propertyId, property.id));
    if (!settings || !Schedule.parse(settings.data).guides.includes(guide))
      throw conflict("Guide is not configured for this property");
  }
  if (moved && changes.status && changes.status !== "booked")
    throw conflict("Move and status change must be separate");
  const [tour] = await db
    .update(tours)
    .set({ ...changes, endAt })
    .where(eq(tours.id, current.id))
    .returning();
  if (!tour) throw notFound("tour");
  const [lead] = await db
    .update(leads)
    .set({ lastActivityAt: new Date() })
    .where(eq(leads.id, tour.leadId))
    .returning();
  if (!lead) throw new Error("Lead unavailable");
  await emitLead(db, lead, "lead.updated");
  const event = moved
    ? "tour.rescheduled"
    : tour.status === "cancelled"
      ? "tour.cancelled"
      : tour.status === "completed"
        ? "tour.completed"
        : "tour.updated";
  await record(db, tour, event, callId);
  return tour;
}
