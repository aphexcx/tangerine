import { z } from "@hono/zod-openapi";

const text = z.string().trim().min(1).max(500);
const money = z.number().finite().nonnegative();
const date = z.iso.date();
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const interval = z.object({ open: time, close: time }).refine((v) => v.open < v.close, {
  message: "Closing time must follow opening time",
});

export const ListingInput = z.object({
  label: text,
  unitId: z.uuid().nullable(),
  bedrooms: z.number().int().nonnegative().max(100),
  bathrooms: z.number().finite().nonnegative().max(100),
  squareFeet: z.number().int().positive().nullable(),
  rentMin: money,
  rentMax: money.nullable(),
  deposit: money.nullable(),
  availableDate: date.nullable(),
  availableCount: z.number().int().nonnegative(),
  leaseLengths: z.array(z.number().int().positive()).max(36),
  special: z.object({ text, endsOn: date }).nullable(),
  status: z.enum(["available", "pending", "off"]),
  source: z.enum(["manual", "import", "connector"]),
});

export const Listing = ListingInput.extend({
  id: z.uuid(),
  propertyId: z.uuid(),
  updatedAt: z.iso.datetime(),
  confirmedAt: z.iso.datetime(),
}).openapi("Listing");

export const FactsInput = z.object({
  freshnessDays: z.number().int().positive().max(365).default(7),
  officeHours: z
    .object({
      monday: z.array(interval).max(4),
      tuesday: z.array(interval).max(4),
      wednesday: z.array(interval).max(4),
      thursday: z.array(interval).max(4),
      friday: z.array(interval).max(4),
      saturday: z.array(interval).max(4),
      sunday: z.array(interval).max(4),
      closures: z.array(date).max(366),
    })
    .nullable(),
  petPolicy: z
    .object({
      kinds: z.array(text).max(20),
      limit: z.number().int().nonnegative().nullable(),
      fees: z.array(z.object({ name: text, amount: money, frequency: text })).max(20),
      text: z.string().max(2000),
    })
    .nullable(),
  parking: z.string().max(2000).nullable(),
  utilitiesIncluded: z.array(text).max(30),
  applicationFee: money.nullable(),
  applicationLink: z.url().nullable(),
  fees: z
    .array(
      z.object({
        name: text,
        amount: money,
        frequency: z.enum(["one_time", "monthly", "yearly"]),
        mandatory: z.boolean(),
      }),
    )
    .max(50),
  amenities: z.array(text).max(50),
  tours: z.string().max(2000).nullable(),
  leasingContact: z
    .object({ name: text, phone: z.string().max(30).nullable(), email: z.email().nullable() })
    .nullable(),
});

export const Facts = FactsInput.extend({
  propertyId: z.uuid(),
  updatedAt: z.iso.datetime(),
}).openapi("PropertyFacts");

export type ListingData = z.infer<typeof ListingInput>;
export type FactsData = z.infer<typeof FactsInput>;

export function validateListing(data: ListingData, today: string): string | null {
  if (data.rentMax !== null && data.rentMax < data.rentMin)
    return "rentMax must be at least rentMin";
  if (data.special !== null && data.special.endsOn < today) return "special has ended";
  return null;
}
