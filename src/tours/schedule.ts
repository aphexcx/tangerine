import { z } from "@hono/zod-openapi";
import { Temporal } from "@js-temporal/polyfill";

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const LocalTime = time;
const interval = z.object({ open: time, close: time }).refine((v) => v.open < v.close);
const day = z
  .array(interval)
  .max(4)
  .refine((items) => {
    const sorted = [...items].sort((a, b) => a.open.localeCompare(b.open));
    return sorted.every(
      (item, index) => index === 0 || (sorted[index - 1]?.close ?? "") <= item.open,
    );
  });
export const Schedule = z
  .object({
    enabled: z.boolean(),
    hours: z.object({
      monday: day,
      tuesday: day,
      wednesday: day,
      thursday: day,
      friday: day,
      saturday: day,
      sunday: day,
      closures: z.array(z.iso.date()).max(366),
    }),
    lengthMinutes: z.number().int().min(1).max(480),
    gapMinutes: z.number().int().min(0).max(480),
    noticeMinutes: z.number().int().min(0).max(525600),
    horizonDays: z.number().int().min(1).max(365),
    capacity: z.number().int().min(1).max(100),
    guides: z.array(z.string().trim().min(1).max(200)).max(100),
    meetingInstructions: z.string().max(4000).nullable(),
    feedIncludePhone: z.boolean(),
  })
  .strict();
export type TourSchedule = z.infer<typeof Schedule>;

export function formatTourTime(instant: Date, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(instant);
}

export function computeSlots(input: {
  schedule: TourSchedule;
  timezone: string;
  from: string;
  through: string;
  propertyClosures: readonly string[];
  bookings: readonly { startAt: Date; endAt: Date }[];
  now: Date;
}): Array<{ start: string; end: string }> {
  const { schedule, timezone, bookings, now } = input;
  if (!schedule.enabled) return [];
  const closed = new Set([...schedule.hours.closures, ...input.propertyClosures]);
  const weekdays = [
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
  ] as const;
  const first = Temporal.PlainDate.from(input.from);
  const last = Temporal.PlainDate.from(input.through);
  const earliest = now.getTime() + schedule.noticeMinutes * 60_000;
  const latest = now.getTime() + schedule.horizonDays * 86_400_000;
  const result: Array<{ start: string; end: string }> = [];
  for (
    let date = first;
    Temporal.PlainDate.compare(date, last) <= 0;
    date = date.add({ days: 1 })
  ) {
    if (closed.has(date.toString())) continue;
    const weekday = weekdays[date.dayOfWeek - 1];
    if (!weekday) throw new Error("Invalid weekday");
    for (const interval of schedule.hours[weekday]) {
      const open = Temporal.PlainTime.from(interval.open);
      const close = Temporal.PlainTime.from(interval.close);
      for (
        let minute = open.hour * 60 + open.minute;
        minute + schedule.lengthMinutes <= close.hour * 60 + close.minute;
        minute += schedule.lengthMinutes + schedule.gapMinutes
      ) {
        const local = date.toPlainDateTime({ hour: Math.floor(minute / 60), minute: minute % 60 });
        const candidates = (["earlier", "later"] as const).map((disambiguation) =>
          local.toZonedDateTime(timezone, { disambiguation }),
        );
        const starts = new Set(
          candidates
            .filter((value) => value.toPlainDateTime().equals(local))
            .map((value) => value.epochMilliseconds),
        );
        for (const start of starts) {
          const end = start + schedule.lengthMinutes * 60_000;
          const zonedStart =
            Temporal.Instant.fromEpochMilliseconds(start).toZonedDateTimeISO(timezone);
          const zonedEnd = Temporal.Instant.fromEpochMilliseconds(end).toZonedDateTimeISO(timezone);
          const withinHours = (value: Temporal.ZonedDateTime) =>
            value.toPlainDate().equals(date) &&
            Temporal.PlainTime.compare(value.toPlainTime(), open) >= 0 &&
            Temporal.PlainTime.compare(value.toPlainTime(), close) <= 0;
          const transition = zonedStart.getTimeZoneTransition("next");
          if (
            !withinHours(zonedEnd) ||
            start < earliest ||
            start > latest ||
            (transition &&
              transition.epochMilliseconds < end &&
              (!withinHours(transition.subtract({ nanoseconds: 1 })) || !withinHours(transition)))
          )
            continue;
          const gap = schedule.gapMinutes * 60_000;
          const boundaries = bookings
            .flatMap((booking) => {
              const first = Math.max(start, booking.startAt.getTime() - gap);
              const last = Math.min(end, booking.endAt.getTime() + gap);
              return first < last
                ? [
                    { at: first, delta: 1 },
                    { at: last, delta: -1 },
                  ]
                : [];
            })
            .sort((a, b) => a.at - b.at || a.delta - b.delta);
          let occupied = 0;
          const full = boundaries.some((boundary) => {
            occupied += boundary.delta;
            return occupied >= schedule.capacity;
          });
          if (!full)
            result.push({ start: new Date(start).toISOString(), end: new Date(end).toISOString() });
        }
      }
    }
  }
  return result.sort((a, b) => a.start.localeCompare(b.start));
}
