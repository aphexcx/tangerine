import { describe, expect, it } from "vitest";
import { computeSlots, formatTourTime, type TourSchedule } from "../../src/tours/schedule.js";

const hours = {
  monday: [],
  tuesday: [],
  wednesday: [],
  thursday: [],
  friday: [],
  saturday: [],
  sunday: [{ open: "00:00", close: "04:00" }],
  closures: [],
};
const schedule: TourSchedule = {
  enabled: true,
  hours,
  lengthMinutes: 30,
  gapMinutes: 0,
  noticeMinutes: 0,
  horizonDays: 365,
  capacity: 1,
  guides: [],
  meetingInstructions: null,
  feedIncludePhone: false,
};
const get = (date: string, options: Partial<Parameters<typeof computeSlots>[0]> = {}) =>
  computeSlots({
    schedule,
    timezone: "America/New_York",
    from: date,
    through: date,
    propertyClosures: [],
    bookings: [],
    now: new Date("2026-01-01T00:00:00Z"),
    ...options,
  });

describe("tour slots", () => {
  it("skips missing local times at spring transition and offers both repeated times in autumn", () => {
    expect(get("2026-03-08").map((slot) => slot.start)).toEqual([
      "2026-03-08T05:00:00.000Z",
      "2026-03-08T05:30:00.000Z",
      "2026-03-08T06:00:00.000Z",
      "2026-03-08T06:30:00.000Z",
      "2026-03-08T07:00:00.000Z",
      "2026-03-08T07:30:00.000Z",
    ]);
    const fall = get("2026-11-01").map((slot) => slot.start);
    expect(fall).toContain("2026-11-01T05:00:00.000Z");
    expect(fall).toContain("2026-11-01T06:00:00.000Z");
    expect(formatTourTime(new Date("2026-11-01T05:00:00Z"), "America/New_York")).toContain("EDT");
    expect(formatTourTime(new Date("2026-11-01T06:00:00Z"), "America/New_York")).toContain("EST");
  });
  it("enforces notice, closures, gaps and capacity", () => {
    expect(get("2026-03-08", { propertyClosures: ["2026-03-08"] })).toEqual([]);
    const future = get("2026-03-08", {
      now: new Date("2026-03-08T05:15:00Z"),
      schedule: { ...schedule, noticeMinutes: 60 },
    });
    expect(future.every((slot) => slot.start >= "2026-03-08T06:15:00.000Z")).toBe(true);
    const blocked = get("2026-03-08", {
      bookings: [
        { startAt: new Date("2026-03-08T05:00:00Z"), endAt: new Date("2026-03-08T05:30:00Z") },
      ],
    });
    expect(blocked.some((slot) => slot.start === "2026-03-08T05:00:00.000Z")).toBe(false);
    expect(
      get("2026-03-08", {
        schedule: { ...schedule, hours: { ...hours, closures: ["2026-03-08"] } },
      }),
    ).toEqual([]);
  });
});
