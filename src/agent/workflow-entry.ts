import { Temporal } from "@js-temporal/polyfill";
import type { StorageDb } from "../db/client.js";
import type { properties } from "../db/schema.js";
import type { BuiltinWorkflow } from "../lines/config.js";
import { listingSearchOutput } from "../listings/call-searches.js";
import { searchListings } from "../listings/search.js";
import { formatTourTime } from "../tours/schedule.js";
import { slots } from "../tours/store.js";
import { loadedListingsGuidance } from "./prompts.js";

type Property = typeof properties.$inferSelect;

export type TourSlotsInput = {
  from: string;
  through: string;
  earliest?: string | null | undefined;
  latest?: string | null | undefined;
};

export const TOUR_SLOTS_RETURNED = 6;
export const ENTRY_TOUR_DAYS = 14;
export const ENTRY_LISTINGS_LOADED = 10;

export async function readTourSlots(
  db: StorageDb,
  property: Property,
  input: TourSlotsInput,
  now: Date,
): Promise<string> {
  const result = await slots(db, property, input.from, input.through, now, undefined, {
    earliest: input.earliest,
    latest: input.latest,
  });
  return JSON.stringify({
    ...result,
    slots: result.slots.slice(0, TOUR_SLOTS_RETURNED).map((slot) => ({
      ...slot,
      localTime: formatTourTime(new Date(slot.start), property.timezone),
    })),
    timezone: property.timezone,
  });
}

export type EntryRead = {
  tool: string;
  input: Record<string, unknown>;
  output: string;
  more?: boolean;
};

type EntryReadSpec = {
  tool: string;
  read(db: StorageDb, property: Property, now: Date): Promise<EntryRead>;
};

export const WORKFLOW_ENTRY_READS: Partial<Record<BuiltinWorkflow["builtinId"], EntryReadSpec>> = {
  tours: {
    tool: "tour_slots",
    async read(db, property, now) {
      const today = Temporal.Instant.fromEpochMilliseconds(now.getTime())
        .toZonedDateTimeISO(property.timezone)
        .toPlainDate();
      const input = {
        from: today.toString(),
        through: today.add({ days: ENTRY_TOUR_DAYS - 1 }).toString(),
        earliest: null,
        latest: null,
      };
      return { tool: "tour_slots", input, output: await readTourSlots(db, property, input, now) };
    },
  },
  availability_answers: {
    tool: "search_listings",
    async read(db, property, now) {
      const result = await searchListings(
        db,
        property.id,
        { bedrooms: null, maxRent: null, moveInDate: null },
        now,
        property.timezone,
        ENTRY_LISTINGS_LOADED + 1,
      );
      return {
        tool: "search_listings",
        input: { bedrooms: null, max_rent: null, move_in_date: null },
        output: listingSearchOutput({
          ...result,
          listings: result.listings.slice(0, ENTRY_LISTINGS_LOADED),
        }),
        more: result.listings.length > ENTRY_LISTINGS_LOADED,
      };
    },
  },
};

export function entryReadBlock(read: EntryRead | null): string | null {
  if (!read) return null;
  if (read.tool === "search_listings")
    return `The server already ran search_listings for this workflow with <tool_input_json>${JSON.stringify(read.input)}</tool_input_json> while preparing this request. Its result, exactly as the tool returns it: <tool_result>${read.output}</tool_result> ${loadedListingsGuidance(read.more === true, ENTRY_LISTINGS_LOADED)}`;
  return `The server already ran ${read.tool} for this workflow with <tool_input_json>${JSON.stringify(read.input)}</tool_input_json> while preparing this request. Its result, exactly as the tool returns it: <tool_result_json>${read.output}</tool_result_json> Answer from this result as if you had called ${read.tool} with that input, and do not call it again with that input. Call ${read.tool} only for other dates or times.`;
}
