import { and, asc, eq, gte, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { StorageDb } from "../db/client.js";
import { leadNameKeySql } from "../db/lead-name.js";
import { calls, leadEvents, leads, listings, tours } from "../db/schema.js";
import { callListingSearches, describeListingSearch } from "../listings/call-searches.js";
import { ListingInput } from "../listings/schemas.js";
import { formatTourTime } from "../tours/schedule.js";
import { enqueueWebhookEvent } from "../webhooks/enqueue.js";

export type Lead = typeof leads.$inferSelect;

export const OPEN_LEAD_STATUSES: Lead["status"][] = ["new", "contacted", "tour_booked", "applied"];

export async function findSamePersonLead(
  db: StorageDb,
  person: { orgId: string; propertyId: string; phone: string; name: string },
) {
  const [lead] = await db
    .select()
    .from(leads)
    .where(
      and(
        eq(leads.orgId, person.orgId),
        eq(leads.propertyId, person.propertyId),
        eq(leads.phone, person.phone),
        inArray(leads.status, OPEN_LEAD_STATUSES),
        eq(leadNameKeySql(leads.name), leadNameKeySql(sql`${person.name}`)),
      ),
    );
  return lead;
}

export function serializeLead(lead: Lead) {
  return {
    ...lead,
    consentAt: lead.consentAt?.toISOString() ?? null,
    lastActivityAt: lead.lastActivityAt.toISOString(),
    createdAt: lead.createdAt.toISOString(),
    updatedAt: lead.updatedAt.toISOString(),
  };
}

export async function findLead(
  db: StorageDb,
  orgId: string,
  id: string,
  propertyIds: readonly string[] | null,
) {
  const [lead] = await db
    .select()
    .from(leads)
    .where(
      and(
        eq(leads.orgId, orgId),
        eq(leads.id, id),
        propertyIds === null ? undefined : inArray(leads.propertyId, [...propertyIds]),
      ),
    )
    .limit(1);
  return lead ?? null;
}

export async function emitLead(db: StorageDb, lead: Lead, type: "lead.created" | "lead.updated") {
  await enqueueWebhookEvent(db, lead.orgId, type, {
    leadId: lead.id,
    propertyId: lead.propertyId,
    status: lead.status,
    lastActivityAt: lead.lastActivityAt.toISOString(),
  });
}

export async function timeline(db: StorageDb, leadId: string) {
  const rows = await db
    .select()
    .from(leadEvents)
    .where(eq(leadEvents.leadId, leadId))
    .orderBy(leadEvents.createdAt, leadEvents.id);
  return rows.map(({ summaryPending: _pending, summaryRetryAt: _retryAt, ...row }) => ({
    ...row,
    createdAt: row.createdAt.toISOString(),
  }));
}

export async function summarizeCall(db: import("../db/client.js").Db, callId: string) {
  await db.transaction(async (tx) => {
    const rows = await tx
      .select({ lead: leads })
      .from(leads)
      .innerJoin(leadEvents, eq(leadEvents.leadId, leads.id))
      .where(and(eq(leadEvents.callId, callId), eq(leadEvents.summaryPending, true)));
    for (const { lead } of rows) {
      const leadCalls = await tx
        .select({ callId: leadEvents.callId })
        .from(leadEvents)
        .where(and(eq(leadEvents.leadId, lead.id), eq(leadEvents.kind, "call")))
        .orderBy(leadEvents.createdAt, leadEvents.id);
      const searched: string[] = [];
      for (const { callId: leadCall } of leadCalls) {
        if (!leadCall) continue;
        const callLeads = await tx
          .select({ leadId: leadEvents.leadId })
          .from(leadEvents)
          .where(and(eq(leadEvents.callId, leadCall), eq(leadEvents.kind, "call")));
        if (callLeads.length === 1)
          searched.push(...(await callListingSearches(tx, leadCall)).map(describeListingSearch));
      }
      const asked = [...new Set([...lead.questions, ...searched].map((item) => item.trim()))];
      const [tour] = await tx
        .select()
        .from(tours)
        .where(
          and(
            eq(tours.leadId, lead.id),
            eq(tours.status, "booked"),
            gte(tours.startAt, new Date()),
          ),
        )
        .orderBy(asc(tours.startAt))
        .limit(1);
      const [listing] = tour?.listingId
        ? await tx.select().from(listings).where(eq(listings.id, tour.listingId))
        : [];
      const label = listing ? ListingInput.safeParse(listing.data).data?.label : undefined;
      const next = tour
        ? `Next: tour booked for ${formatTourTime(tour.startAt, tour.timezone)}${label ? ` at ${label}` : ""}.`
        : lead.nextStep
          ? `Next: ${lead.nextStep}`
          : "Next: contact the prospect about the inquiry.";
      const wants = [
        lead.moveInDate ? `Move-in: ${lead.moveInDate}` : null,
        lead.bedrooms !== null ? `Bedrooms: ${lead.bedrooms}` : null,
        lead.budget !== null ? `Monthly budget: ${lead.budget}` : null,
        lead.pets ? `Pets: ${lead.pets}` : null,
        lead.leaseLength ? `Lease length: ${lead.leaseLength}` : null,
      ]
        .filter(Boolean)
        .join("; ");
      const summary = [
        wants ? `Wants: ${wants}.` : "Wants: not specified.",
        asked.length
          ? `Asked: ${asked.join("; ")}${/[.?!]["'”)\]]*$/.test(asked.at(-1) ?? "") ? "" : "."}`
          : "Asked: none recorded.",
        next,
      ].join(" ");
      const [updated] = await tx
        .update(leads)
        .set({ summary })
        .where(eq(leads.id, lead.id))
        .returning();
      if (updated && summary !== lead.summary) await emitLead(tx, updated, "lead.updated");
    }
    await tx.update(leadEvents).set({ summaryPending: false }).where(eq(leadEvents.callId, callId));
  });
}

export async function summarizeNextClosedCall(db: import("../db/client.js").Db) {
  const [row] = await db
    .select({ id: calls.id })
    .from(leadEvents)
    .innerJoin(calls, eq(calls.id, leadEvents.callId))
    .where(
      and(
        eq(leadEvents.summaryPending, true),
        ne(calls.status, "in_progress"),
        or(isNull(leadEvents.summaryRetryAt), lte(leadEvents.summaryRetryAt, new Date())),
      ),
    )
    .orderBy(asc(leadEvents.summaryRetryAt), asc(leadEvents.createdAt), asc(leadEvents.id))
    .limit(1);
  if (!row) return;
  try {
    await summarizeCall(db, row.id);
  } catch (error) {
    await db
      .update(leadEvents)
      .set({ summaryRetryAt: new Date(Date.now() + 60_000) })
      .where(and(eq(leadEvents.callId, row.id), eq(leadEvents.summaryPending, true)));
    throw error;
  }
}
