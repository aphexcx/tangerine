import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { type CustomWorkflow, type LineSnapshot, validateLineRevision } from "../lines/config.js";

const inputSchema = z.strictObject({
  body: z.string().trim().min(1).max(4000),
  callerStatedName: z.string().trim().max(100).nullable(),
  callerStatedCallback: z.string().trim().max(40).nullable(),
  details: z
    .array(
      z.strictObject({
        index: z.number().int().min(0).max(9),
        value: z.union([z.string(), z.number()]),
      }),
    )
    .max(10),
});

type Input = z.infer<typeof inputSchema>;
export type CustomMessageDraft = Omit<Input, "details"> & {
  details: { label: string; type: "text" | "phone" | "date" | "number"; value: string | number }[];
};

export type CustomMessageAdapter = {
  transact<T>(
    run: (
      context: {
        snapshot: LineSnapshot;
        propertyId: string;
        activeWorkflowId: string;
        identity: "verified" | "attempted" | "not_attempted";
      },
      save: (draft: CustomMessageDraft) => Promise<void>,
    ) => Promise<T>,
  ): Promise<T>;
};

export const customMessageDefinition: Anthropic.Tool = {
  name: "save_custom_message",
  description:
    "Save an office message for the active custom workflow. Collect its declared details first. Resolve a spoken date to one YYYY-MM-DD date using the local date. For a range or vague date, ask once for a single date. If the caller cannot or will not narrow it, provide the caller's original words as the date value prefixed with 'Caller stated: '. Never ask for payment card, bank or account credentials. If offered, ask the caller not to share them. Do not claim a message was saved unless this tool succeeds.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      body: { type: "string" },
      callerStatedName: { type: ["string", "null"] },
      callerStatedCallback: { type: ["string", "null"] },
      details: {
        type: "array",
        items: {
          type: "object",
          properties: { index: { type: "integer" }, value: { type: ["string", "number"] } },
          required: ["index", "value"],
          additionalProperties: false,
        },
      },
    },
    required: ["body", "callerStatedName", "callerStatedCallback", "details"],
    additionalProperties: false,
  },
};

const credentials =
  /\b(?:password|passcode|pin|cvv|cvc|security code|credit card|debit card|card number|bank account|routing number|account credentials|social security)\b/i;
const phone = /^\+?[0-9 ()-]{7,40}$/;
const cardLike = /(?:^|\D)(?:\d[ -]?){12,}/;

class Rejection extends Error {
  constructor(
    readonly code: string,
    readonly instruction: string,
    readonly field?: { label: string; type: string },
  ) {
    super(code);
  }
}

const unavailable = () =>
  new Rejection(
    "unavailable",
    "This workflow is unavailable. Tell the caller the message could not be saved and ask if there is anything else you can help with.",
  );

function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function containsCardLike(value: string, body = false): boolean {
  if (!body) return cardLike.test(value);
  const withoutPhones = value.replace(
    /(?<![\d+])(?:\d{3}-\d{3}-\d{4}|\(\d{3}\) \d{3}-\d{4}|\+\d{1,3}[ -]?\d{3}[ -]?\d{3}[ -]?\d{4})(?!\d)/g,
    (phone, offset: number) => {
      const before = value.slice(0, offset);
      const after = value.slice(offset + phone.length);
      const prefix = before.match(/(?:\d[ -]?){2,}\s*$/)?.[0].trim();
      const suffix = after.match(/^\s*((?:\d[ -]?){2,})/)?.[1]?.trim();
      if ((prefix && !isDate(prefix)) || (suffix && !isDate(suffix))) return phone;
      return " PHONE ";
    },
  );
  const withoutDates = withoutPhones.replace(
    /(?<![\d-])\d{4}-\d{2}-\d{2}(?![\d-])/g,
    (date, offset: number) => {
      const before = withoutPhones.slice(0, offset);
      const after = withoutPhones.slice(offset + date.length);
      return isDate(date) &&
        !/(?:\d[ -]?){7,}\s*$/.test(before) &&
        !/^\s*(?:\d[ -]?){7,}/.test(after)
        ? " DATE "
        : date;
    },
  );
  return cardLike.test(withoutDates);
}

function validate(input: Input, workflow: CustomWorkflow): CustomMessageDraft {
  if (workflow.kind !== "custom" || !workflow.enabled) throw unavailable();
  if (
    [
      input.body,
      input.callerStatedName,
      input.callerStatedCallback,
      ...input.details.map((d) => String(d.value)),
    ].some((v) => v !== null && credentials.test(v))
  )
    throw new Rejection(
      "credentials",
      "Do not collect payment or account credentials. Tell the caller not to share them, remove them, and do not say the message was saved.",
    );
  if (
    containsCardLike(input.body, true) ||
    [
      input.callerStatedName,
      input.callerStatedCallback,
      ...input.details.map((d) => String(d.value)),
    ].some((v) => v !== null && containsCardLike(v))
  )
    throw new Rejection(
      "card_data",
      "Do not collect payment card numbers. If the caller gave a card number, tell them not to share it and leave it out. Otherwise, write dates as YYYY-MM-DD and phone numbers with hyphens, each in its own detail, then try again. Do not say the message was saved until it succeeds.",
    );
  if (workflow.details.some((field) => credentials.test(field.label)))
    throw new Rejection(
      "credentials",
      "Do not collect payment or account credentials. Tell the caller not to share them, and do not say the message was saved.",
    );
  if (input.callerStatedCallback && !phone.test(input.callerStatedCallback))
    throw new Rejection(
      "invalid_callback",
      "The callback number is invalid. Ask the caller for a phone number and try again.",
    );
  const values = new Map<number, string | number>();
  for (const entry of input.details) {
    if (values.has(entry.index) || !workflow.details[entry.index])
      throw new Rejection(
        "unknown_detail",
        "Use each declared detail index at most once, then try again.",
      );
    values.set(entry.index, entry.value);
  }
  const details: CustomMessageDraft["details"] = [];
  for (const [index, field] of workflow.details.entries()) {
    const raw = values.get(index);
    if (raw === undefined || (typeof raw === "string" && !raw.trim())) {
      if (field.required)
        throw new Rejection("missing_detail", `Ask for ${field.label}, then try again.`, field);
      continue;
    }
    const value = typeof raw === "string" ? raw.trim() : raw;
    if (
      field.type === "number"
        ? typeof value !== "number" || !Number.isFinite(value)
        : typeof value !== "string" ||
          value.length > 1000 ||
          (field.type === "phone" && !phone.test(value)) ||
          (field.type === "date" && !isDate(value) && !/^Caller stated: \S/i.test(value))
    )
      throw new Rejection(
        "invalid_detail",
        field.type === "date"
          ? `For ${field.label}, use one calendar date in YYYY-MM-DD format. For a range or vague date, ask once for a single date. If the caller cannot or will not narrow it, use their original words prefixed with 'Caller stated: ', then try again.`
          : `Correct ${field.label} as ${field.type}, then try again.`,
        field,
      );
    details.push({
      label: field.label,
      type:
        field.type === "date" && typeof value === "string" && !isDate(value) ? "text" : field.type,
      value,
    });
  }
  return { ...input, details };
}

export async function runCustomMessage(
  input: unknown,
  adapter: CustomMessageAdapter | undefined,
  log?: { warn: (data: Record<string, unknown>, message: string) => void },
): Promise<{ output: string; isError: boolean }> {
  const parsed = inputSchema.safeParse(input);
  try {
    if (!adapter) throw unavailable();
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0];
      const instruction =
        field === "body"
          ? "Provide a nonempty message body of at most 4000 characters."
          : field === "callerStatedName"
            ? "Provide the caller's name as text of at most 100 characters, or null."
            : field === "callerStatedCallback"
              ? "Provide the callback as text of at most 40 characters, or null."
              : "Provide details as an array of up to 10 entries, each with an index from 0 to 9 and a text or numeric value.";
      throw new Rejection("invalid_input", `${instruction} Correct the tool input and try again.`);
    }
    await adapter.transact(async (context, save) => {
      if (
        context.snapshot.kind !== "configured" ||
        !context.propertyId ||
        !context.activeWorkflowId
      )
        throw unavailable();
      const snapshot = context.snapshot.revision;
      const allowed = new Set(snapshot.workflows.flatMap((workflow) => workflow.collectionIds));
      const revision = validateLineRevision(snapshot, allowed);
      if (revision.propertyId !== context.propertyId) throw unavailable();
      const workflow = revision.workflows.find((item) => item.id === context.activeWorkflowId);
      if (workflow?.kind !== "custom" || !workflow.enabled) throw unavailable();
      if (workflow.identification === "required" && context.identity !== "verified")
        throw new Rejection(
          "identity_required",
          "Complete the required identification before trying again.",
        );
      if (
        workflow.identification === "try_then_continue" &&
        context.identity !== "verified" &&
        context.identity !== "attempted"
      )
        throw new Rejection(
          "identity_attempt_required",
          "Attempt identification before trying again.",
        );
      if (!["verified", "attempted", "not_attempted"].includes(context.identity))
        throw unavailable();
      await save(validate(parsed.data, workflow));
    });
    return {
      output: "The office message was saved. Do not promise a response time.",
      isError: false,
    };
  } catch (error) {
    const rejection =
      error instanceof Rejection
        ? error
        : new Rejection(
            "save_failed",
            "Tell the caller the message could not be saved and ask if there is anything else you can help with.",
          );
    log?.warn(
      {
        reason: rejection.code,
        ...(rejection.field
          ? { detailLabel: rejection.field.label, detailType: rejection.field.type }
          : {}),
      },
      "office message rejected",
    );
    return {
      output: `The message could not be saved. Do not say it was saved. ${rejection.instruction} Do not end the call unless the caller is done.`,
      isError: true,
    };
  }
}
