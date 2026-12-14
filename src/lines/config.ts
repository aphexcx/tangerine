import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { routingSchema } from "./routing.js";

const identifier = z.string().trim().min(1).max(100);
const identificationRule = z.enum(["required", "try_then_continue", "not_needed"]);
const builtinId = z.enum([
  "report_repair",
  "request_status",
  "emergencies",
  "document_answers",
  "leasing_inquiry",
  "availability_answers",
  "tours",
]);

const leasingQuestion = z.enum([
  "email",
  "moveInDate",
  "bedrooms",
  "budget",
  "pets",
  "leaseLength",
  "source",
]);
const leasingSettings = z
  .strictObject({
    questions: z.array(z.strictObject({ field: leasingQuestion, required: z.boolean() })).max(7),
    askTextConsent: z.boolean(),
  })
  .superRefine((value, ctx) => {
    if (new Set(value.questions.map((question) => question.field)).size !== value.questions.length)
      ctx.addIssue({ code: "custom", message: "Leasing questions must be unique" });
  });

const BUILTIN_WORKFLOWS = {
  report_repair: { version: 1, minimumIdentification: "try_then_continue" },
  request_status: { version: 1, minimumIdentification: "required" },
  emergencies: { version: 1, minimumIdentification: "not_needed" },
  document_answers: { version: 1, minimumIdentification: "not_needed" },
  leasing_inquiry: { version: 1, minimumIdentification: "not_needed" },
  availability_answers: { version: 1, minimumIdentification: "not_needed" },
  tours: { version: 1, minimumIdentification: "not_needed" },
} as const satisfies Record<
  z.infer<typeof builtinId>,
  { version: 1; minimumIdentification: z.infer<typeof identificationRule> }
>;

export const builtinWorkflow = z.strictObject({
  id: identifier,
  kind: z.literal("builtin"),
  builtinId,
  version: z.literal(1),
  enabled: z.boolean(),
  identification: identificationRule,
  collectionIds: z.array(identifier).max(10),
  leasingSettings: leasingSettings.optional(),
});

const detail = z.strictObject({
  label: z.string().trim().min(1).max(100),
  type: z.enum(["text", "phone", "date", "number"]),
  required: z.boolean(),
});

export const customWorkflow = z.strictObject({
  id: identifier,
  kind: z.literal("custom"),
  enabled: z.boolean(),
  name: z.string().trim().min(1).max(100),
  appliesWhen: z.string().trim().min(1).max(500),
  guidance: z.string().trim().max(500).optional(),
  collectionIds: z.array(identifier).max(10),
  details: z.array(detail).max(10),
  identification: identificationRule,
  outcome: z.enum(["save_office_message", "transfer"]),
  departmentId: identifier.optional(),
});

const templateId = z.enum(["maintenance", "front_desk", "prospective_tenants", "blank"]);
export const lineRevisionShape = z.strictObject({
  schemaVersion: z.literal(1),
  lineId: identifier,
  propertyId: identifier,
  revision: z.number().int().positive().safe(),
  name: z.string().trim().min(1).max(100),
  routing: routingSchema.optional(),
  template: z.strictObject({ id: templateId, version: z.literal(1) }).optional(),
  workflows: z.array(z.discriminatedUnion("kind", [builtinWorkflow, customWorkflow])).max(20),
});
const lineRevision = lineRevisionShape.superRefine((line, ctx) => {
  const ids = new Set<string>();
  const builtins = new Set<string>();
  const collections = new Set<string>();
  const rank = { not_needed: 0, try_then_continue: 1, required: 2 } as const;
  for (const [index, workflow] of line.workflows.entries()) {
    const path = ["workflows", index];
    if (
      workflow.kind === "custom" &&
      ((workflow.outcome === "transfer") !== !!workflow.departmentId ||
        (workflow.departmentId &&
          !line.routing?.departments.some((department) => department.id === workflow.departmentId)))
    )
      ctx.addIssue({
        code: "custom",
        path: [...path, "departmentId"],
        message: "Select a configured department for transfer",
      });
    if (ids.has(workflow.id))
      ctx.addIssue({
        code: "custom",
        path: [...path, "id"],
        message: "Workflow IDs must be unique",
      });
    ids.add(workflow.id);
    for (const collection of workflow.collectionIds) collections.add(collection);
    if (new Set(workflow.collectionIds).size !== workflow.collectionIds.length)
      ctx.addIssue({
        code: "custom",
        path: [...path, "collectionIds"],
        message: "Collection IDs must be unique",
      });
    if (workflow.kind !== "builtin") continue;
    if (workflow.builtinId === "leasing_inquiry" && workflow.identification !== "not_needed")
      ctx.addIssue({
        code: "custom",
        path: [...path, "identification"],
        message: "Leasing inquiries do not identify residents",
      });
    if ((workflow.builtinId === "leasing_inquiry") !== (workflow.leasingSettings !== undefined))
      ctx.addIssue({
        code: "custom",
        path: [...path, "leasingSettings"],
        message: "Leasing settings belong to the leasing inquiry workflow",
      });
    if (builtins.has(workflow.builtinId))
      ctx.addIssue({
        code: "custom",
        path: [...path, "builtinId"],
        message: "Each built-in workflow can appear only once",
      });
    builtins.add(workflow.builtinId);
    if (
      rank[workflow.identification] <
      rank[BUILTIN_WORKFLOWS[workflow.builtinId].minimumIdentification]
    )
      ctx.addIssue({
        code: "custom",
        path: [...path, "identification"],
        message: "Identification is below the built-in minimum",
      });
    if (workflow.builtinId === "emergencies" && !workflow.enabled)
      ctx.addIssue({
        code: "custom",
        path: [...path, "enabled"],
        message: "Emergencies must be enabled",
      });
    if (workflow.builtinId === "emergencies" && workflow.identification !== "not_needed")
      ctx.addIssue({
        code: "custom",
        path: [...path, "identification"],
        message: "Emergencies must be available without identification",
      });
  }
  if (!builtins.has("emergencies"))
    ctx.addIssue({
      code: "custom",
      path: ["workflows"],
      message: "An enabled emergency workflow is required",
    });
  if (collections.size > 10)
    ctx.addIssue({
      code: "custom",
      path: ["workflows"],
      message: "A line can use at most 10 document collections",
    });
});

export type IdentificationRule = z.infer<typeof identificationRule>;
export type BuiltinWorkflowId = z.infer<typeof builtinId>;
export type BuiltinWorkflow = z.infer<typeof builtinWorkflow>;
export type WorkflowDetail = z.infer<typeof detail>;
export type CustomWorkflow = z.infer<typeof customWorkflow>;
export type Workflow = BuiltinWorkflow | CustomWorkflow;
export type TemplateId = z.infer<typeof templateId>;
export type LineRevision = z.infer<typeof lineRevision>;
export type LineTemplate = { id: TemplateId; version: 1; name: string; workflows: Workflow[] };
export type LineSnapshot =
  | { kind: "legacy"; revision: LineRevision }
  | { kind: "configured"; revision: LineRevision };

const snapshotEnvelope = z.strictObject({
  kind: z.enum(["legacy", "configured"]),
  revision: z.unknown(),
});

export function validateLineSnapshot(
  value: unknown,
  propertyId: string,
  allowedCollectionIds: ReadonlySet<string> = new Set(),
): LineSnapshot {
  const snapshot = snapshotEnvelope.parse(value);
  if (snapshot.revision === null || snapshot.revision === undefined) {
    throw new Error("Line revision unavailable");
  }
  const revision = resolveLineRevision(snapshot.revision, propertyId, allowedCollectionIds);
  if (
    snapshot.kind === "legacy" &&
    !isDeepStrictEqual(revision, resolveLineRevision(undefined, propertyId))
  ) {
    throw new Error("Invalid legacy line snapshot");
  }
  return { kind: snapshot.kind, revision };
}

export function configuredSession(snapshot: string | null, propertyId: string): boolean {
  if (snapshot === null) return false;
  return validateSessionSnapshot(snapshot, propertyId).kind === "configured";
}

export function validateLineRevision(
  value: unknown,
  allowedCollectionIds: ReadonlySet<string> = new Set(),
): LineRevision {
  const revision = lineRevision.parse(value);
  for (const workflow of revision.workflows) {
    if (workflow.collectionIds.some((id) => !allowedCollectionIds.has(id))) {
      throw new Error("A selected document collection is unavailable for this property");
    }
  }
  return revision;
}

const emergency: BuiltinWorkflow = {
  id: "emergencies",
  kind: "builtin",
  builtinId: "emergencies",
  version: 1,
  enabled: true,
  identification: "not_needed",
  collectionIds: [],
};
const repair: BuiltinWorkflow = {
  id: "report_repair",
  kind: "builtin",
  builtinId: "report_repair",
  version: 1,
  enabled: true,
  identification: "try_then_continue",
  collectionIds: [],
};
const status: BuiltinWorkflow = {
  id: "request_status",
  kind: "builtin",
  builtinId: "request_status",
  version: 1,
  enabled: true,
  identification: "required",
  collectionIds: [],
};
const documents: BuiltinWorkflow = {
  id: "document_answers",
  kind: "builtin",
  builtinId: "document_answers",
  version: 1,
  enabled: true,
  identification: "not_needed",
  collectionIds: [],
};
const availability: BuiltinWorkflow = {
  id: "availability_answers",
  kind: "builtin",
  builtinId: "availability_answers",
  version: 1,
  enabled: true,
  identification: "not_needed",
  collectionIds: [],
};
const toursWorkflow: BuiltinWorkflow = {
  id: "tours",
  kind: "builtin",
  builtinId: "tours",
  version: 1,
  enabled: true,
  identification: "not_needed",
  collectionIds: [],
};
const inquiry: BuiltinWorkflow = {
  id: "inquiry",
  kind: "builtin",
  builtinId: "leasing_inquiry",
  version: 1,
  enabled: true,
  collectionIds: [],
  identification: "not_needed",
  leasingSettings: {
    questions: [
      { field: "moveInDate", required: true },
      { field: "bedrooms", required: true },
      { field: "budget", required: false },
      { field: "pets", required: false },
    ],
    askTextConsent: false,
  },
};

function freezeTemplateData(value: object): void {
  for (const child of Object.values(value)) {
    if (typeof child === "object" && child !== null && !Object.isFrozen(child)) {
      freezeTemplateData(child);
    }
  }
  Object.freeze(value);
}

export const LINE_TEMPLATES: readonly LineTemplate[] = [
  {
    id: "maintenance",
    version: 1,
    name: "Maintenance line",
    workflows: [repair, status, emergency, documents],
  },
  {
    id: "front_desk",
    version: 1,
    name: "Front desk",
    workflows: [
      repair,
      status,
      emergency,
      documents,
      availability,
      inquiry,
      toursWorkflow,
      {
        id: "office_message",
        kind: "custom",
        enabled: true,
        name: "Leave a message",
        appliesWhen: "The caller wants to leave a message for the office",
        collectionIds: [],
        details: [],
        identification: "not_needed",
        outcome: "save_office_message",
      },
    ],
  },
  {
    id: "prospective_tenants",
    version: 1,
    name: "Prospective tenants",
    workflows: [emergency, documents, availability, inquiry, toursWorkflow],
  },
  { id: "blank", version: 1, name: "Blank", workflows: [emergency] },
];
freezeTemplateData(LINE_TEMPLATES);

export function resolveLineRevision(
  value: unknown,
  propertyId: string,
  allowedCollectionIds: ReadonlySet<string> = new Set(),
): LineRevision {
  if (value === null || value === undefined) {
    const template = LINE_TEMPLATES[0];
    if (!template) throw new Error("Maintenance template is unavailable");
    return validateLineRevision({
      schemaVersion: 1,
      lineId: "legacy-maintenance",
      propertyId,
      revision: 1,
      name: template.name,
      template: { id: template.id, version: template.version },
      workflows: template.workflows,
    });
  }
  const revision = validateLineRevision(value, allowedCollectionIds);
  if (revision.propertyId !== propertyId) throw new Error("Line belongs to a different property");
  return revision;
}

export function resolveLineSnapshot(
  value: unknown,
  propertyId: string,
  allowedCollectionIds: ReadonlySet<string> = new Set(),
): LineSnapshot {
  return {
    kind: value === null || value === undefined ? "legacy" : "configured",
    revision: resolveLineRevision(value, propertyId, allowedCollectionIds),
  };
}

export class InvalidSessionSnapshotError extends Error {
  constructor() {
    super("Invalid session line snapshot");
  }
}

export function validateSessionSnapshot(value: string | null, propertyId: string): LineSnapshot {
  const legacy = resolveLineSnapshot(undefined, propertyId);
  if (value === null) return legacy;
  try {
    const snapshot: unknown = JSON.parse(value);
    if (isDeepStrictEqual(snapshot, legacy)) return legacy;
    const parsed = z
      .strictObject({ kind: z.literal("configured"), revision: z.unknown() })
      .parse(snapshot);
    const revision = lineRevision.parse(parsed.revision);
    if (revision.propertyId !== propertyId) throw new InvalidSessionSnapshotError();
    return { kind: "configured", revision };
  } catch {
    throw new InvalidSessionSnapshotError();
  }
}

export function loadLineSnapshot(value: string | null, propertyId: string): LineSnapshot {
  return validateSessionSnapshot(value, propertyId);
}
