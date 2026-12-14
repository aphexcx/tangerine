import type { CallContext } from "../agent/types.js";
import type { CallTurn } from "../db/schema.js";

type ToolEnvelope = { output?: unknown; isError?: unknown };

const LOOKUP_SUCCESS = "Caller confirmed for unit ";

function successfulLookup(turn: CallTurn): boolean {
  if (turn.toolName !== "lookup_resident") return false;
  const envelope = turn.toolOutput;
  if (typeof envelope !== "object" || envelope === null) return false;
  const { output, isError } = envelope as ToolEnvelope;
  return isError === false && typeof output === "string" && output.startsWith(LOOKUP_SUCCESS);
}

export function restoreCallContext(input: {
  resident: CallContext["resident"];
  unit: CallContext["unit"];
  pendingEmergencyCallback: boolean;
  lookupEvidence?: string | null;
}): Pick<CallContext, "callerVerified" | "pendingEmergencyCallback"> {
  const verified = Boolean(verifiedLookupAt(input.lookupEvidence, input.resident, input.unit));
  return {
    callerVerified: verified,
    pendingEmergencyCallback: input.pendingEmergencyCallback,
  };
}

export { successfulLookup };

export function subjectSafeOrders(
  orders: CallContext["openWorkOrders"],
  callId: string,
  residentId: string,
  unitId: string,
): CallContext["openWorkOrders"] {
  return orders.filter(
    (order) =>
      order.callId !== callId || (order.residentId === residentId && order.unitId === unitId),
  );
}

export function verifiedLookupAt(
  evidence: string | null | undefined,
  resident: Pick<NonNullable<CallContext["resident"]>, "id"> | null,
  unit: Pick<NonNullable<CallContext["unit"]>, "id"> | null,
): Date | undefined {
  if (!evidence || !resident || !unit) return undefined;
  try {
    const value: unknown = JSON.parse(evidence);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    if (
      record.residentId !== resident.id ||
      record.unitId !== unit.id ||
      typeof record.nonce !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        record.nonce,
      ) ||
      typeof record.verifiedAt !== "number" ||
      !Number.isSafeInteger(record.verifiedAt) ||
      record.verifiedAt <= 0 ||
      record.verifiedAt > Date.now()
    )
      return undefined;
    const at = new Date(record.verifiedAt);
    if (
      !Number.isFinite(at.getTime()) ||
      JSON.stringify({
        residentId: record.residentId,
        unitId: record.unitId,
        verifiedAt: record.verifiedAt,
        nonce: record.nonce,
      }) !== evidence
    )
      return undefined;
    return at;
  } catch {
    return undefined;
  }
}

export function callbackNumberFromAssistantHistory(turns: readonly CallTurn[]): string | undefined {
  return callbackNumberFromAssistantText(
    turns.filter((turn) => turn.role === "agent").at(-1)?.content,
  );
}

export function callbackNumberFromAssistantText(content: string | undefined): string | undefined {
  if (!content?.includes("?")) return undefined;
  const match = content.match(/\+[1-9]\d{6,14}\b/g);
  return match?.length === 1 ? match[0] : undefined;
}
