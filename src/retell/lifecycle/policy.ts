import { z } from "zod";
import { E164, isProtectedRetellNumber } from "../protected-numbers.js";

export const INACTIVITY_MS = 15 * 86_400_000;
const phone = z.string().regex(E164);
export const enrollmentSchema = z
  .object({
    version: z.literal(1),
    phoneNumber: phone,
    agentId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    purchasedAt: z.iso.datetime(),
    purchaseReference: z.string().trim().min(1).max(200),
    enrolledAt: z.iso.datetime(),
    lastModificationTimestamp: z.number().int().nonnegative(),
  })
  .strict();
export type Enrollment = z.infer<typeof enrollmentSchema>;
type RecordValue = Record<string, unknown>;
const record = z.record(z.string(), z.unknown());
const pageSchema = z.object({
  items: z.array(record).max(1000),
  has_more: z.boolean(),
  pagination_key: z.string().min(1).optional(),
});

export function assertDesignatedNumber(number: string, protectedNumbers: readonly string[]): void {
  phone.parse(number);
  if (isProtectedRetellNumber(number, protectedNumbers))
    throw new Error("Protected existing application number; operation refused");
}

export function validateOwnership(
  value: RecordValue,
  number: string,
  agentId: string,
  protectedNumbers: readonly string[],
): { modified: number; bound: boolean } {
  assertDesignatedNumber(number, protectedNumbers);
  if (
    value.phone_number !== number ||
    !["retell-twilio", "retell-telnyx"].includes(String(value.phone_number_type))
  )
    throw new Error("Number is not the designated Retell-managed number");
  const modified = z.number().int().nonnegative().parse(value.last_modification_timestamp);
  const agents: string[] = [];
  for (const key of [
    "inbound_agents",
    "outbound_agents",
    "inbound_sms_agents",
    "outbound_sms_agents",
  ]) {
    if (value[key] === undefined || value[key] === null) continue;
    const entries = z.array(z.object({ agent_id: z.string().min(1) })).parse(value[key]);
    agents.push(...entries.map((entry) => entry.agent_id));
  }
  for (const key of [
    "inbound_agent_id",
    "outbound_agent_id",
    "inbound_sms_agent_id",
    "outbound_sms_agent_id",
  ]) {
    if (value[key] === undefined || value[key] === null) continue;
    agents.push(z.string().min(1).parse(value[key]));
  }
  if (agents.some((agent) => agent !== agentId))
    throw new Error("Foreign agent bindings; number is not ours");
  if (
    value.inbound_webhook_url ||
    value.inbound_sms_webhook_url ||
    value.fallback_number ||
    value.inbound_fallback_enabled ||
    value.sip_outbound_trunk_config
  )
    throw new Error("Dynamic routing or forwarding prevents ownership verification");
  return { modified, bound: agents.length > 0 };
}

export class LifecycleReader {
  constructor(
    private readonly key: string,
    readonly protectedNumbers: readonly string[],
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    if (!key) throw new Error("RETELL_API_KEY is required");
  }

  private async request(path: string, body?: RecordValue): Promise<unknown> {
    const response = await this.fetchImpl(`https://api.retellai.com${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${this.key}`, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error("Retell read failed; activity coverage unavailable");
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.length;
        if (bytes > 2_097_152) throw new Error("Retell read exceeded safety limit");
        chunks.push(chunk.value);
      }
    } finally {
      await reader.cancel();
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }

  async number(number: string): Promise<RecordValue> {
    assertDesignatedNumber(number, this.protectedNumbers);
    return record.parse(await this.request(`/get-phone-number/${encodeURIComponent(number)}`));
  }

  async activity(kind: "calls" | "chats", filter: RecordValue): Promise<RecordValue[]> {
    const items: RecordValue[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const response = pageSchema.parse(
        await this.request(`/v3/list-${kind}`, {
          limit: 100,
          sort_order: "descending",
          filter_criteria: filter,
          ...(cursor ? { pagination_key: cursor } : {}),
        }),
      );
      items.push(...response.items);
      if (items.length > 10_000) throw new Error("Activity exceeds bounded audit limit");
      if (!response.has_more) return items;
      if (!response.pagination_key || cursors.has(response.pagination_key))
        throw new Error("Incomplete activity pagination");
      cursors.add(response.pagination_key);
      cursor = response.pagination_key;
    }
    throw new Error("Activity pagination limit reached");
  }
}

export async function enrollNumber(
  reader: LifecycleReader,
  input: {
    phoneNumber: string;
    agentId: string;
    purchasedAt: string;
    purchaseReference: string;
    confirmTestNumber: string;
    confirmExistingBindings?: string;
  },
  now = Date.now(),
): Promise<Enrollment> {
  assertDesignatedNumber(input.phoneNumber, reader.protectedNumbers);
  if (input.confirmTestNumber !== input.phoneNumber)
    throw new Error("Explicit test-number confirmation required");
  const ownership = validateOwnership(
    await reader.number(input.phoneNumber),
    input.phoneNumber,
    input.agentId,
    reader.protectedNumbers,
  );
  if (ownership.bound && input.confirmExistingBindings !== input.agentId)
    throw new Error("Existing bindings need explicit Tangerine agent confirmation");
  const enrollment = enrollmentSchema.parse({
    version: 1,
    phoneNumber: input.phoneNumber,
    agentId: input.agentId,
    purchasedAt: input.purchasedAt,
    purchaseReference: input.purchaseReference,
    enrolledAt: new Date(now).toISOString(),
    lastModificationTimestamp: ownership.modified,
  });
  if (Date.parse(enrollment.purchasedAt) > now || ownership.modified > now)
    throw new Error("Future purchase or modification timestamp");
  return enrollment;
}

export async function auditNumber(
  reader: LifecycleReader,
  enrollment: Enrollment,
  number: string,
  now = Date.now(),
) {
  assertDesignatedNumber(number, reader.protectedNumbers);
  const parsed = enrollmentSchema.parse(enrollment);
  if (parsed.phoneNumber !== number) throw new Error("Number is not enrolled in this file");
  const ownership = validateOwnership(
    await reader.number(number),
    number,
    parsed.agentId,
    reader.protectedNumbers,
  );
  if (ownership.modified !== parsed.lastModificationTimestamp)
    throw new Error("Number configuration changed since enrollment; reverify ownership");
  let latest = Date.parse(parsed.purchasedAt);
  if (latest > now || Date.parse(parsed.enrolledAt) > now)
    throw new Error("Future enrollment or purchase timestamp");
  let active = false;
  const calls = new Map<string, RecordValue>();
  for (const field of ["from_number", "to_number"]) {
    for (const call of await reader.activity("calls", {
      [field]: { type: "string", op: "eq", value: number },
    })) {
      if (call[field] !== number) throw new Error("Call filter returned an unrelated number");
      const id = z.string().min(1).parse(call.call_id);
      calls.set(id, call);
    }
  }
  const chats = await reader.activity("chats", {
    agent_id: { type: "enum", op: "in", value: [parsed.agentId] },
  });
  for (const [kind, rows] of [
    ["call", [...calls.values()]],
    ["chat", chats],
  ] as const) {
    for (const row of rows) {
      if (kind === "chat" && row.agent_id !== parsed.agentId)
        throw new Error("Chat filter returned an unrelated agent");
      const status = z
        .enum(
          kind === "call"
            ? ["registered", "ongoing", "ended", "error", "not_connected"]
            : ["ongoing", "ended", "error"],
        )
        .parse(row[`${kind}_status`]);
      if (status === "ongoing" || status === "registered") active = true;
      const start = z.number().int().nonnegative().parse(row.start_timestamp);
      const end =
        row.end_timestamp === undefined || row.end_timestamp === null
          ? null
          : z.number().int().nonnegative().parse(row.end_timestamp);
      if (end === null && !["ongoing", "registered"].includes(status))
        throw new Error("Ended activity lacks its final timestamp");
      if (start > now || (end !== null && (end > now || end < start)))
        throw new Error("Activity clock is inconsistent");
      latest = Math.max(latest, start, end ?? start);
    }
  }
  return {
    number,
    checkedAt: new Date(now).toISOString(),
    callsObserved: calls.size,
    agentChatsObserved: chats.length,
    lastObservedActivityOrPurchase: new Date(latest).toISOString(),
    active,
    strictlyMoreThan15Days: !active && now - latest > INACTIVITY_MS,
    coverageVerified: false as const,
    eligibleForRelease: false as const,
    reasons: [
      "Retell history can omit early call/SMS setup failures and deleted or expired sessions.",
      "Chat activity is conservatively agent-scoped; per-number exhaustive messaging coverage is unavailable.",
      "Purchase time is operator-supplied, not an immutable provider purchase record. Release remains blocked.",
    ],
  };
}
