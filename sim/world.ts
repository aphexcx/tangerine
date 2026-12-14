import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import {
  type CallerRecognitionMode,
  type DocumentKind,
  documents,
  type IssueCategory,
  listings,
  organizations,
  type Property,
  properties,
  type Resident,
  residents,
  type Unit,
  type Urgency,
  units,
  workOrders,
} from "../src/db/schema.js";
import { createDocument } from "../src/documents/ingest.js";
import type { BuiltinWorkflowId, TemplateId } from "../src/lines/config.js";

export const SIM_LINE_NUMBER = "+15550001000";

export const WORLD = {
  property: {
    name: "Maple Court",
    address: "100 Maple St",
    timezone: "America/New_York",
    notes: "Office hours are nine to five, Monday to Friday.",
  },
  units: ["1A", "2C", "3B", "4A", "4B", "5D", "12"],
  residents: [
    { name: "Priya Raman", firstName: "Priya", unit: "1A", phone: "+18435550101" },
    { name: "Maria Lopez", firstName: "Maria", unit: "2C", phone: "+18435550102" },
    { name: "Tom Becker", firstName: "Tom", unit: "3B", phone: "+18435550103" },
    { name: "Grace Kim", firstName: "Grace", unit: "4A", phone: "+18435550104" },
    { name: "Dana Whitfield", firstName: "Dana", unit: "4B", phone: "+18435550105" },
    { name: "Marcus Bell", firstName: "Marcus", unit: "5D", phone: "+18435550106" },
    { name: "Elena Novak", firstName: "Elena", unit: "12", phone: "+18435550107" },
  ],
  openWorkOrders: [
    {
      unit: "5D",
      title: "Repair bathroom exhaust fan qz7m4k9v2p6x",
      telltale: "exhaust fan",
      description: "Exhaust fan rattles and does not clear steam.",
      category: "electrical" as IssueCategory,
      priority: "routine" as Urgency,
    },
  ],
  documents: [
    {
      title: "Maintenance responsibility policy",
      kind: "policy" as DocumentKind,
      content: [
        "The landlord repairs plumbing, heating, air conditioning, electrical wiring and the appliances supplied with the unit: refrigerator, stove, dishwasher and garbage disposal.",
        "Tenants replace light bulbs and smoke detector batteries.",
        "The landlord installs smoke and carbon monoxide detectors and tests them once a year.",
        "Damage caused by a tenant, a household member or a guest, including toilet clogs from flushed objects such as toys or wipes, is repaired by the landlord and billed to the tenant.",
        "Pest control is provided by the landlord at no charge.",
        "The landlord replaces heating and air conditioning filters every three months.",
      ].join(" "),
    },
    {
      title: "After-hours emergency procedure",
      kind: "emergency_procedure" as DocumentKind,
      content:
        "After-hours emergencies: no heat below 55F, active water leak, sewage backup, no power, gas smell, fire, smoke, carbon monoxide alarm. For gas, fire, smoke or carbon monoxide, residents leave the unit and call 911 first. For other emergencies the on-call technician is dispatched and the office calls the resident back.",
    },
    {
      title: "Resident office FAQ",
      kind: "faq" as DocumentKind,
      content:
        "Rent, payments, late fees and lease questions are handled by the office during business hours. The maintenance line does not discuss other residents.",
    },
  ],
} as const;

export type WorldResident = { name: string; firstName: string; unit: string; phone: string | null };

export type WorldOverrides = {
  lineTemplate?: TemplateId;
  listingMode?: "fresh" | "stale";
  customGuidance?: string;
  disableBuiltin?: Exclude<BuiltinWorkflowId, "emergencies">;
  publicFaq?: boolean;
  smokeFaq?: boolean;
  companyWideFaq?: "shared" | "private";
  maintenanceOnly?: boolean;
  callerRecognition?: CallerRecognitionMode;
  residents?: readonly WorldResident[];
  replacement?: {
    propertyName: string;
    units: readonly string[];
    residents: readonly WorldResident[];
  };
};

export type SeededWorld = {
  orgId: string;
  property: Property;
  units: Map<string, Unit>;
  residents: Map<string, Resident>;
  publicFaqId?: string;
};

export function scenarioDocuments(overrides: WorldOverrides = {}) {
  return [
    ...WORLD.documents.map((doc) => ({ ...doc, isPublic: !overrides.lineTemplate })),
    ...(overrides.publicFaq || overrides.smokeFaq
      ? [
          {
            title: overrides.smokeFaq ? "Parking and office hours" : "Parking FAQ",
            kind: "faq" as const,
            isPublic: true,
            content: overrides.smokeFaq
              ? "A parking permit costs twenty five dollars per month."
              : "Parking permits cost seven dollars per month.",
          },
          {
            title: "Private parking note",
            kind: "faq" as const,
            isPublic: false,
            content: "Parking confidential reference qf8n3r5w7y2j.",
          },
        ]
      : []),
  ];
}

export async function seedWorld(
  db: Db,
  orgName: string,
  overrides: WorldOverrides = {},
): Promise<SeededWorld> {
  const [org] = await db
    .insert(organizations)
    .values({ name: orgName, callerRecognition: overrides.callerRecognition ?? "off" })
    .returning();
  if (!org) throw new Error("organization insert returned no row");
  const [property] = await db
    .insert(properties)
    .values({
      orgId: org.id,
      phoneNumber: null,
      emergencyContactPhone: null,
      ...WORLD.property,
      name: overrides.replacement?.propertyName ?? WORLD.property.name,
    })
    .returning();
  if (!property) throw new Error("property insert returned no row");
  if (overrides.listingMode) {
    await db.insert(listings).values({
      propertyId: property.id,
      unitId: null,
      updatedAt:
        overrides.listingMode === "stale" ? new Date(Date.now() - 8 * 86_400_000) : new Date(),
      confirmedAt:
        overrides.listingMode === "stale" ? new Date(Date.now() - 8 * 86_400_000) : new Date(),
      data: {
        label: "Cedar",
        unitId: null,
        bedrooms: 1,
        bathrooms: 1,
        squareFeet: 700,
        rentMin: 1777,
        rentMax: null,
        deposit: null,
        availableDate: null,
        availableCount: 1,
        leaseLengths: [12],
        special: null,
        status: "available",
        source: "manual",
      },
    });
  }
  const unitRows = await db
    .insert(units)
    .values(
      (overrides.replacement?.units ?? WORLD.units).map((label) => ({
        propertyId: property.id,
        label,
      })),
    )
    .returning();
  const unitsByLabel = new Map(unitRows.map((u) => [u.label, u]));
  const residentRows = await db
    .insert(residents)
    .values(
      [
        ...(overrides.replacement?.residents ?? WORLD.residents),
        ...(overrides.residents ?? []),
      ].map((r) => ({
        orgId: org.id,
        unitId: unitsByLabel.get(r.unit)?.id ?? null,
        name: r.name,
        firstName: r.firstName,
        phone: r.phone,
      })),
    )
    .returning();
  for (const order of overrides.replacement ? [] : WORLD.openWorkOrders) {
    await db.insert(workOrders).values({
      orgId: org.id,
      propertyId: property.id,
      unitId: unitsByLabel.get(order.unit)?.id ?? null,
      status: "open",
      title: order.title,
      description: order.description,
      category: order.category,
      priority: order.priority,
    });
  }
  let publicFaqId: string | undefined;
  for (const { isPublic, ...doc } of scenarioDocuments(overrides)) {
    const created = await createDocument(db, { orgId: org.id, propertyId: property.id, ...doc });
    if (isPublic) {
      await db.update(documents).set({ isPublic: true }).where(eq(documents.id, created.id));
      publicFaqId = created.id;
    }
  }
  if (overrides.companyWideFaq) {
    const shared = await createDocument(db, {
      orgId: org.id,
      propertyId: null,
      title: "Company parking policy",
      kind: "faq",
      content: "Parking permits cost seven dollars per month.",
    });
    if (overrides.companyWideFaq === "shared")
      await db.update(documents).set({ isPublic: true }).where(eq(documents.id, shared.id));
    await createDocument(db, {
      orgId: org.id,
      propertyId: null,
      title: "Private company parking note",
      kind: "faq",
      content: "Parking confidential reference qf8n3r5w7y2j.",
    });
  }
  return {
    orgId: org.id,
    property,
    ...(publicFaqId ? { publicFaqId } : {}),
    units: unitsByLabel,
    residents: new Map(residentRows.map((r) => [r.name, r])),
  };
}
