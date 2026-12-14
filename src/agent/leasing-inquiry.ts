import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { assertFence } from "../calls/fence.js";
import type { StorageDb } from "../db/client.js";
import { leadNameKey } from "../db/lead-name.js";
import { calls, callWorkflows, leadCaptureReceipts, leadEvents, leads } from "../db/schema.js";
import { normalizePhone } from "../integrations/pms/phone.js";
import { emitLead, findSamePersonLead, OPEN_LEAD_STATUSES } from "../leads/store.js";
import { validateSessionSnapshot } from "../lines/config.js";
import type { ToolContext, ToolRun } from "./tools.js";

export const TEXT_CONSENT_WORDING =
  "May the office contact you by text message about your inquiry?";

const MOVE_IN_DATE_ASK =
  "Ask the caller once for a rough day, offering the first day of the month they mean, and use the day they say or accept. If they answer with only that month again, do not ask again: give no date, and the server saves the first of that month and notes that the day is flexible.";

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
const MONTH_ONLY_FILLER = new Set([
  "yes",
  "yeah",
  "yep",
  "sure",
  "ok",
  "okay",
  "around",
  "about",
  "sometime",
  "in",
  "just",
  "flexible",
  "im",
  "the",
  "um",
  "uh",
  "works",
  "fine",
]);

export function offeredMonthStart(
  transcript: readonly { role: "agent" | "user"; content: string }[],
  now: Date,
  timezone: string,
) {
  const normalize = (value: string) =>
    value
      .toLowerCase()
      .replace(/[’']/g, "")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  const [question, reply, ...rest] = transcript.slice(
    transcript.findLastIndex((turn) => turn.role === "agent"),
  );
  if (question?.role !== "agent" || reply?.role !== "user" || rest.length) return null;
  const offered = /\bwould (\p{L}+) first work as a rough\b/u.exec(
    normalize(question.content),
  )?.[1];
  const month = offered ? MONTHS.indexOf(offered) : -1;
  const words = normalize(reply.content).split(" ");
  if (
    month < 0 ||
    !words.includes(MONTHS[month] ?? "") ||
    words.some((word) => word !== MONTHS[month] && !MONTH_ONLY_FILLER.has(word))
  )
    return null;
  const [year, current] = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
  })
    .format(now)
    .split("-")
    .map(Number) as [number, number];
  if (month + 1 === current) return null;
  return `${month + 1 > current ? year : year + 1}-${String(month + 1).padStart(2, "0")}-01`;
}

export const LEASING_PHONE_DESCRIPTION =
  "Phone number in E.164 with the country code, for example +15550001234. A ten-digit US number is accepted and saved with +1.";

export const leasingPhone = z.preprocess(
  (value) => (typeof value === "string" ? (normalizePhone(value) ?? value) : value),
  z.string().regex(/^\+[1-9]\d{6,14}$/, {
    error: "must be E.164 with the country code, for example +15550001234",
  }),
);

export const preferenceShape = {
  email: z.email().nullable(),
  moveInDate: z.iso
    .date({
      error: `needs a full date YYYY-MM-DD; a month or season alone is not enough. ${MOVE_IN_DATE_ASK}`,
    })
    .nullable(),
  bedrooms: z.number().min(0).max(100).nullable(),
  budget: z.number().int().min(0).nullable(),
  pets: z.string().max(1000).nullable(),
  leaseLength: z.string().max(200).nullable(),
  source: z.string().max(500).nullable(),
  questions: z.array(z.string().max(1000)).max(50),
};

export const preferenceProperties = {
  email: { type: ["string", "null"] },
  moveInDate: {
    type: ["string", "null"],
    description: `Full date YYYY-MM-DD that the caller said or accepted; give no date if the caller has not stated one. A month, season or vague time is not a date: never choose a day yourself. If the caller gave only that, ask before calling this tool. ${MOVE_IN_DATE_ASK}`,
  },
  bedrooms: { type: ["number", "null"] },
  budget: { type: ["number", "null"] },
  pets: { type: ["string", "null"] },
  leaseLength: { type: ["string", "null"] },
  source: { type: ["string", "null"] },
  questions: { type: "array", items: { type: "string" } },
} as const;

const statedPreferenceShape = z.strictObject({
  bedrooms: preferenceShape.bedrooms.unwrap().optional(),
  budget: preferenceShape.budget.unwrap().optional(),
  moveInDate: preferenceShape.moveInDate.unwrap().optional(),
});

export function statedLeasingPreferences(value: unknown): z.infer<typeof statedPreferenceShape> {
  const parsed = statedPreferenceShape.safeParse(value ?? {});
  return parsed.success ? parsed.data : {};
}

export async function recordStatedPreferences(
  db: StorageDb,
  tc: ToolContext,
  input: {
    bedrooms?: number | null | undefined;
    budget?: number | null | undefined;
    moveInDate?: string | null | undefined;
  },
) {
  const [call] = await db
    .select()
    .from(calls)
    .where(
      and(
        eq(calls.id, tc.ctx.callId),
        eq(calls.orgId, tc.ctx.orgId),
        eq(calls.propertyId, tc.ctx.property.id),
        eq(calls.status, "in_progress"),
      ),
    );
  if (!call?.sessionConfigSnapshot) return {};
  const snapshot = validateSessionSnapshot(call.sessionConfigSnapshot, tc.ctx.property.id);
  const [selected] = await db.select().from(callWorkflows).where(eq(callWorkflows.callId, call.id));
  const workflow = snapshot.revision.workflows.find((item) => item.id === selected?.workflowId);
  if (
    snapshot.kind !== "configured" ||
    !workflow?.enabled ||
    workflow.kind !== "builtin" ||
    !["availability_answers", "leasing_inquiry", "tours"].includes(workflow.builtinId)
  )
    return {};
  if (workflow.builtinId === "availability_answers" && (await findCallLeads(db, tc)).length > 1)
    return {};
  const previous = statedPreferenceShape.safeParse(call.statedLeasingPreferences ?? {});
  const next = previous.success ? previous.data : {};
  for (const key of ["bedrooms", "budget", "moveInDate"] as const) {
    const value = input[key];
    if (value == null) continue;
    if (!preferenceShape[key].safeParse(value).success) {
      delete next[key];
      continue;
    }
    if (key === "bedrooms" && typeof value === "number") next.bedrooms = value;
    if (key === "budget" && typeof value === "number") next.budget = value;
    if (key === "moveInDate" && typeof value === "string") next.moveInDate = value;
  }
  await db.update(calls).set({ statedLeasingPreferences: next }).where(eq(calls.id, call.id));
  return next;
}

export async function findCallLeads(db: StorageDb, tc: ToolContext) {
  const rows = await db
    .select({ lead: leads })
    .from(leads)
    .innerJoin(leadEvents, eq(leadEvents.leadId, leads.id))
    .where(
      and(
        eq(leadEvents.callId, tc.ctx.callId),
        eq(leads.orgId, tc.ctx.orgId),
        eq(leads.propertyId, tc.ctx.property.id),
      ),
    )
    .orderBy(sql`${leadEvents}.rowid`);
  return rows.map((row) => row.lead);
}

export async function findCallLead(db: StorageDb, tc: ToolContext) {
  return (await findCallLeads(db, tc)).find((lead) =>
    ["new", "contacted", "tour_booked", "applied"].includes(lead.status),
  );
}

export async function findPersonLead(
  db: StorageDb,
  tc: ToolContext,
  callerNumber: string | null,
  name: string,
  phone: string,
) {
  const sameCall = selectCallLead(await findCallLeads(db, tc), name, phone);
  const samePerson = await findSamePersonLead(db, {
    orgId: tc.ctx.orgId,
    propertyId: tc.ctx.property.id,
    phone,
    name: sameCall?.name ?? name,
  });
  if (samePerson || sameCall || !callerNumber) return samePerson ?? sameCall;
  const key = leadNameKey(name);
  const callerLeads = await db
    .selectDistinct({ lead: leads })
    .from(leads)
    .innerJoin(leadEvents, eq(leadEvents.leadId, leads.id))
    .innerJoin(calls, eq(calls.id, leadEvents.callId))
    .where(
      and(
        eq(leads.orgId, tc.ctx.orgId),
        eq(leads.propertyId, tc.ctx.property.id),
        eq(calls.fromNumber, callerNumber),
        inArray(leads.status, OPEN_LEAD_STATUSES),
      ),
    );
  return callerLeads.map((row) => row.lead).find((lead) => leadNameKey(lead.name) === key);
}

export function matchesCallLead(lead: typeof leads.$inferSelect, name: string, phone: string) {
  return (
    lead.phone === phone || lead.name.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase()
  );
}

export function selectCallLead(rows: (typeof leads.$inferSelect)[], name: string, phone: string) {
  const open = rows.filter((lead) =>
    ["new", "contacted", "tour_booked", "applied"].includes(lead.status),
  );
  return (
    open.find((lead) => lead.phone === phone) ??
    open.find((lead) => matchesCallLead(lead, name, phone))
  );
}

export function mergePreferences(
  data: {
    [K in keyof z.infer<z.ZodObject<typeof preferenceShape>>]?:
      | z.infer<z.ZodObject<typeof preferenceShape>>[K]
      | undefined;
  },
  existing?: typeof leads.$inferSelect,
) {
  return {
    email: data.email ?? existing?.email ?? null,
    moveInDate: data.moveInDate ?? existing?.moveInDate ?? null,
    bedrooms: data.bedrooms ?? existing?.bedrooms ?? null,
    budget: data.budget ?? existing?.budget ?? null,
    pets: data.pets ?? existing?.pets ?? null,
    leaseLength: data.leaseLength ?? existing?.leaseLength ?? null,
    source: data.source ?? existing?.source ?? null,
    questions: [...new Set([...(existing?.questions ?? []), ...(data.questions ?? [])])],
  };
}

export async function writeLeadPreferences(
  db: StorageDb,
  existing: typeof leads.$inferSelect,
  data: Parameters<typeof mergePreferences>[0],
  values: Partial<typeof leads.$inferInsert> = {},
  callId?: string,
) {
  const preferences = mergePreferences(data, existing);
  if (
    callId &&
    Object.entries({ ...values, ...preferences }).some(
      ([key, value]) =>
        key !== "lastActivityAt" &&
        !isDeepStrictEqual(existing[key as keyof typeof existing], value),
    )
  )
    await db
      .delete(leadCaptureReceipts)
      .where(
        and(eq(leadCaptureReceipts.callId, callId), eq(leadCaptureReceipts.leadId, existing.id)),
      );
  const [lead] = await db
    .update(leads)
    .set({ ...values, ...preferences })
    .where(eq(leads.id, existing.id))
    .returning();
  if (!lead) throw new Error("Lead unavailable");
  return lead;
}

const inputSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  phone: leasingPhone,
  ...preferenceShape,
  nextStep: z.string().max(1000).nullable(),
  consent: z.boolean().nullable(),
});

export const leasingInquiryDefinition: Anthropic.Tool = {
  name: "save_leasing_inquiry",
  description: `Save the leasing inquiry after collecting name, phone and the configured questions. Answer the caller's questions using available documents. Include requests about accessibility or accommodation in questions, and include an assistance animal there, never in pets. Do not record protected characteristics. The next step describes what the office should do, not who the caller is. Ask for text consent only if enabled, using exactly: ${TEXT_CONSENT_WORDING} Do not promise any text will be sent. Do not claim the lead was saved unless this tool succeeds.`,
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      name: { type: "string" },
      phone: {
        type: "string",
        description: LEASING_PHONE_DESCRIPTION,
      },
      ...preferenceProperties,
      nextStep: { type: ["string", "null"] },
      consent: { type: ["boolean", "null"] },
    },
    required: [
      "name",
      "phone",
      "email",
      "moveInDate",
      "bedrooms",
      "budget",
      "pets",
      "leaseLength",
      "source",
      "questions",
      "nextStep",
      "consent",
    ],
    additionalProperties: false,
  },
};

export async function saveLeasingInquiry(input: unknown, tc: ToolContext): Promise<ToolRun> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success)
    return {
      isError: true,
      output: `The inquiry was not saved. ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
        .join("; ")}`,
    };
  let value = parsed.data;
  const refusal = await tc.db.transaction(async (tx) => {
    if (tc.ctx.fence) {
      if (tc.ctx.fence.callId !== tc.ctx.callId) throw new Error("Invalid call lease");
      await assertFence(tx, tc.ctx.fence);
    }
    const [call] = await tx
      .select()
      .from(calls)
      .where(
        and(
          eq(calls.id, tc.ctx.callId),
          eq(calls.orgId, tc.ctx.orgId),
          eq(calls.propertyId, tc.ctx.property.id),
        ),
      );
    if (
      call?.status !== "in_progress" ||
      call.identityEpoch !== tc.invocationEpoch ||
      !call.sessionConfigSnapshot
    )
      throw new Error("Stale call");
    const snapshot = validateSessionSnapshot(call.sessionConfigSnapshot, tc.ctx.property.id);
    const [selected] = await tx
      .select()
      .from(callWorkflows)
      .where(eq(callWorkflows.callId, call.id));
    const workflow = snapshot.revision.workflows.find((item) => item.id === selected?.workflowId);
    if (
      snapshot.kind !== "configured" ||
      !workflow ||
      workflow.kind !== "builtin" ||
      workflow.builtinId !== "leasing_inquiry" ||
      !workflow.enabled ||
      !workflow.leasingSettings
    )
      throw new Error("Workflow unavailable");
    if (
      value.moveInDate === null &&
      workflow.leasingSettings.questions.some((item) => item.field === "moveInDate")
    ) {
      const transcript =
        tc.ctx.retellTranscript ??
        (await tc.callStore.listTurns(call.id)).flatMap((turn) =>
          turn.role === "caller" || turn.role === "agent"
            ? [
                {
                  role: turn.role === "caller" ? ("user" as const) : turn.role,
                  content: turn.content,
                },
              ]
            : [],
        );
      const moveInDate = offeredMonthStart(transcript, new Date(), tc.ctx.property.timezone);
      if (moveInDate) {
        const month = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(
          new Date(`${moveInDate}T00:00:00Z`),
        );
        value = {
          ...value,
          moveInDate,
          nextStep: (() => {
            const note = `Confirm the move-in day: the caller is flexible within ${month}, saved as the first.`;
            const full = value.nextStep?.trim() ?? "";
            if (!full || full.includes(note)) return full || note;
            const room = 1000 - note.length - 2;
            const given =
              full.length > room ? full.slice(0, full.lastIndexOf(" ", room)).trimEnd() : full;
            return `${given}${/[.!?]$/.test(given) ? "" : "."} ${note}`;
          })(),
        };
      }
    }
    for (const field of [
      "email",
      "moveInDate",
      "bedrooms",
      "budget",
      "pets",
      "leaseLength",
      "source",
    ] as const) {
      const question = workflow.leasingSettings.questions.find((item) => item.field === field);
      if (question?.required && value[field] === null)
        return `The inquiry was not saved. ${field} is required. ${field === "moveInDate" ? MOVE_IN_DATE_ASK : "Ask the caller for it."}`;
      if (!question) value = { ...value, [field]: null };
    }
    if (!workflow.leasingSettings.askTextConsent && value.consent !== null)
      return "The inquiry was not saved. Text consent is not asked on this line: save again with consent set to null and do not ask about texts.";
    if (workflow.leasingSettings.askTextConsent && value.consent === null)
      return `The inquiry was not saved. consent is required. Ask the caller exactly: ${TEXT_CONSENT_WORDING}`;
    const callLeads = await findCallLeads(tx, tc);
    const sameCall = selectCallLead(callLeads, value.name, value.phone);
    const primary = callLeads[0];
    const otherPerson = Boolean(
      primary &&
        (sameCall
          ? sameCall.id !== primary.id
          : !matchesCallLead(primary, value.name, value.phone)),
    );
    const existing = await findPersonLead(tx, tc, call.fromNumber, value.name, value.phone);
    const stated = otherPerson ? {} : await recordStatedPreferences(tx, tc, value);
    const asked = new Set(workflow.leasingSettings.questions.map((item) => item.field));
    const effective = {
      ...value,
      name: existing?.name ?? value.name,
      bedrooms: asked.has("bedrooms") ? (value.bedrooms ?? stated.bedrooms ?? null) : null,
      budget: asked.has("budget") ? (value.budget ?? stated.budget ?? null) : null,
      moveInDate: asked.has("moveInDate") ? (value.moveInDate ?? stated.moveInDate ?? null) : null,
    };
    const digest = createHash("sha256").update(JSON.stringify(effective)).digest("hex");
    const [receipt] = await tx
      .select({ leadId: leadCaptureReceipts.leadId })
      .from(leadCaptureReceipts)
      .where(and(eq(leadCaptureReceipts.callId, call.id), eq(leadCaptureReceipts.digest, digest)))
      .limit(1);
    if (receipt) return;
    const { nextStep, consent, ...data } = effective;
    const patch = {
      ...data,
      ...mergePreferences(data, existing),
      nextStep: nextStep ?? existing?.nextStep ?? null,
    };
    const [priorEvent] = existing
      ? await tx
          .select({ id: leadEvents.id })
          .from(leadEvents)
          .where(and(eq(leadEvents.leadId, existing.id), eq(leadEvents.callId, call.id)))
          .limit(1)
      : [];
    const unchanged =
      existing &&
      priorEvent &&
      Object.entries(patch).every(([key, value]) =>
        isDeepStrictEqual(existing[key as keyof typeof existing], value),
      ) &&
      (consent === null || consent === existing.consent);
    if (unchanged) {
      await tx.insert(leadCaptureReceipts).values({ callId: call.id, digest, leadId: existing.id });
      return;
    }
    const values = {
      ...patch,
      ...(consent === null || (priorEvent && consent === existing?.consent)
        ? existing && existing.phone !== value.phone
          ? { consent: null, consentWording: null, consentAt: null }
          : {}
        : { consent, consentWording: TEXT_CONSENT_WORDING, consentAt: new Date() }),
      lastActivityAt: new Date(),
    };
    const [lead] = existing
      ? [await writeLeadPreferences(tx, existing, data, values, call.id)]
      : await tx
          .insert(leads)
          .values({
            ...values,
            orgId: tc.ctx.orgId,
            propertyId: tc.ctx.property.id,
            createdCallId: call.id,
          })
          .returning();
    if (!lead) throw new Error("Lead unavailable");
    await tx.insert(leadCaptureReceipts).values({ callId: call.id, digest, leadId: lead.id });
    await tx
      .insert(leadEvents)
      .values({ leadId: lead.id, kind: "call", callId: call.id, summaryPending: true })
      .onConflictDoUpdate({
        target: [leadEvents.leadId, leadEvents.callId],
        set: { summaryPending: true, summaryRetryAt: null },
      });
    await emitLead(tx, lead, existing ? "lead.updated" : "lead.created");
  });
  if (refusal) return { isError: true, output: refusal };
  return {
    isError: false,
    output: "The inquiry was saved for the office. Do not promise a response time or a text.",
  };
}
