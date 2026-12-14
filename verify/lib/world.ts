import type { Cell } from "./cell.js";

export const LINE_NUMBER = "+15550002000";
export const AGENT_ID = "agent_verify_line";
export const TRANSFER_NUMBER = "+15550009911";
export const UNKNOWN_CALLER = "+15550109999";

export const RESIDENTS = {
  dana: { name: "Dana Reyes", unit: "2B", phone: "+15550100201" },
  sam: { name: "Sam Okafor", unit: "3C", phone: "+15550100301" },
} as const;

export type WorldExtra = "openWorkOrder" | "listings" | "facts" | "tours";

export type World = {
  orgId: string;
  propertyId: string;
  units: Record<string, string>;
  residents: Record<keyof typeof RESIDENTS, string>;
};

export async function seedWorld(cell: Cell, extras: readonly WorldExtra[]): Promise<World> {
  const units: Record<string, string> = {};
  for (const label of ["1A", "2B", "3C"]) {
    const unit = await cell.api<{ id: string }>("POST", `/properties/${cell.propertyId}/units`, {
      label,
    });
    units[label] = unit.id;
  }
  const residents = {} as Record<keyof typeof RESIDENTS, string>;
  for (const [key, resident] of Object.entries(RESIDENTS) as [
    keyof typeof RESIDENTS,
    (typeof RESIDENTS)[keyof typeof RESIDENTS],
  ][]) {
    const created = await cell.api<{ id: string }>("POST", "/residents", {
      name: resident.name,
      phone: resident.phone,
      unitId: units[resident.unit],
    });
    residents[key] = created.id;
  }
  await cell.api("POST", "/documents", {
    propertyId: cell.propertyId,
    title: "Pet policy",
    kind: "policy",
    content:
      "Maple Court allows up to two pets per home. Dogs and cats are welcome. The monthly pet rent is thirty five dollars per pet. There is no breed restriction for cats.",
  });
  await cell.api("POST", "/documents", {
    propertyId: cell.propertyId,
    title: "Parking",
    kind: "policy",
    content:
      "Each home has one assigned parking space. Guest parking is on the north side of the building and is free for up to forty eight hours.",
  });
  if (extras.includes("openWorkOrder"))
    await cell.api("POST", "/work-orders", {
      propertyId: cell.propertyId,
      unitId: units["3C"],
      residentId: residents.sam,
      title: "Bedroom window does not latch",
      description: "The bedroom window in 3C does not latch closed.",
      priority: "routine",
      category: "structural",
    });
  if (extras.includes("listings"))
    await cell.api("POST", `/properties/${cell.propertyId}/listings`, {
      label: "Two bedroom, two bath",
      unitId: units["1A"],
      bedrooms: 2,
      bathrooms: 2,
      squareFeet: 950,
      rentMin: 1850,
      rentMax: null,
      deposit: 500,
      availableDate: "2026-04-01",
      availableCount: 1,
      leaseLengths: [12],
      special: null,
      status: "available",
      source: "manual",
    });
  if (extras.includes("facts"))
    await cell.api("PUT", `/properties/${cell.propertyId}/facts`, {
      freshnessDays: 7,
      officeHours: null,
      petPolicy: null,
      parking: null,
      utilitiesIncluded: [],
      applicationFee: 50,
      applicationLink: null,
      fees: [{ name: "Utilities and trash", amount: 65, frequency: "monthly", mandatory: true }],
      amenities: [],
      tours: null,
      leasingContact: null,
    });
  if (extras.includes("tours")) {
    const weekday = [{ open: "09:00", close: "17:00" }];
    await cell.api("PUT", `/properties/${cell.propertyId}/tour-settings`, {
      enabled: true,
      hours: {
        monday: weekday,
        tuesday: weekday,
        wednesday: weekday,
        thursday: weekday,
        friday: weekday,
        saturday: [],
        sunday: [],
        closures: [],
      },
      lengthMinutes: 30,
      gapMinutes: 0,
      noticeMinutes: 120,
      horizonDays: 7,
      capacity: 1,
      guides: ["Leasing office"],
      meetingInstructions: "Meet at the leasing office by the front entrance.",
      feedIncludePhone: false,
    });
  }
  return { orgId: cell.orgId, propertyId: cell.propertyId, units, residents };
}
