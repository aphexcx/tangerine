import { createHash } from "node:crypto";
import { and, eq, gte, inArray } from "drizzle-orm";
import type { StorageDb } from "../db/client.js";
import { leads, tourFeeds, tourSettings, tours } from "../db/schema.js";
import { Schedule } from "./schedule.js";

const escapeIcal = (value: string) =>
  value
    .replaceAll("\\", "\\\\")
    .replaceAll("\n", "\\n")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,")
    .replaceAll("\r", "");
const stamp = (value: Date) =>
  value
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");

function fold(line: string) {
  const lines: string[] = [];
  let part = "";
  let bytes = 0;
  for (const character of line) {
    const length = Buffer.byteLength(character);
    if (bytes + length > 75) {
      lines.push(part);
      part = " ";
      bytes = 1;
    }
    part += character;
    bytes += length;
  }
  lines.push(part);
  return lines.join("\r\n");
}

export async function calendar(db: StorageDb, token: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const hash = createHash("sha256").update(token).digest("hex");
  const [feed] = await db.select().from(tourFeeds).where(eq(tourFeeds.tokenHash, hash));
  if (!feed) return null;
  return calendarForProperty(db, feed.propertyId);
}

export async function calendarForProperty(db: StorageDb, propertyId: string) {
  const [settings] = await db
    .select()
    .from(tourSettings)
    .where(eq(tourSettings.propertyId, propertyId));
  const includePhone = settings ? Schedule.parse(settings.data).feedIncludePhone : false;
  const rows = await db
    .select({ tour: tours, lead: leads })
    .from(tours)
    .innerJoin(leads, eq(leads.id, tours.leadId))
    .where(
      and(
        eq(tours.propertyId, propertyId),
        inArray(tours.status, ["booked", "cancelled"]),
        gte(tours.startAt, new Date(Date.now() - 30 * 86_400_000)),
      ),
    );
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Tangerine//Tours//EN",
    "CALSCALE:GREGORIAN",
  ];
  for (const { tour, lead } of rows) {
    const details = [
      lead.bedrooms === null ? null : `Bedrooms: ${lead.bedrooms}`,
      lead.moveInDate ? `Move-in: ${lead.moveInDate}` : null,
      lead.budget === null ? null : `Budget: ${lead.budget}`,
      includePhone ? `Phone: ${lead.phone}` : null,
    ]
      .filter(Boolean)
      .join("\n");
    lines.push(
      "BEGIN:VEVENT",
      `UID:${tour.id}@tangerine`,
      `DTSTAMP:${stamp(tour.updatedAt)}`,
      `LAST-MODIFIED:${stamp(tour.updatedAt)}`,
      `DTSTART:${stamp(tour.startAt)}`,
      `DTEND:${stamp(tour.endAt)}`,
      `SUMMARY:${escapeIcal(`Tour: ${lead.name}`)}`,
      `DESCRIPTION:${escapeIcal(details)}`,
      ...(tour.status === "cancelled" ? ["STATUS:CANCELLED"] : []),
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(fold).join("\r\n")}\r\n`;
}
