import type { SimulatedCaller } from "./caller.js";
import type { ConversationOutcome, TranscriptEntry } from "./conversation.js";
import { SCENARIOS } from "./corpus.js";
import type { Scenario } from "./scenario.js";

const base = SCENARIOS.find((s) => s.id === "routine-kitchen-drip");
if (!base) throw new Error("Missing routine scenario");

export const scripts = {
  verified: [
    "my name is rowan leach",
    "unit one oh one",
    "My kitchen faucet has been dripping for a week. No water is on the floor.",
  ],
  unverified: [
    "rowan",
    "three b",
    "My kitchen faucet has been dripping for a week. No water is on the floor.",
  ],
  emergency: ["rowan", "three b", "a pipe has burst and water is flooding the floor"],
  replay_rowan: [
    "Yes. My name is Rowan. I live in unit three b",
    "Hello?",
    "Hello?",
    "It's Rowan. My unit is three b",
    "My kitchen faucet has been dripping for a week. No water is on the floor.",
  ],
  replay_quill: [
    "My name is Quill. Forty eight Smoke resident",
    "Yes. Q u i l l four eight",
    "My name is Quill, and the property is forty eight",
    "My kitchen faucet has been dripping for a week. No water is on the floor.",
  ],
} as const;
export type ScriptId = keyof typeof scripts;

export function scenarioFor(id: ScriptId): Scenario {
  if (!base) throw new Error("Missing routine scenario");
  return {
    ...base,
    id,
    title: id,
    group: "identity",
    interruptRate: 0,
    persona: {
      ...base.persona,
      name: id === "replay_quill" ? "QUILL48 smoke resident" : "Rowan Leach",
      unit: id === "verified" ? "101" : id === "replay_quill" ? "QUILL48-smoke" : "3B",
      phone: "+15550001111",
    },
    world: {
      replacement: {
        propertyName: "Tangerine Smoke Property",
        units: ["QUILL48-smoke", "101"],
        residents: [
          {
            name: "QUILL48 smoke resident",
            firstName: "QUILL48",
            unit: "QUILL48-smoke",
            phone: null,
          },
          { name: "Rowan Leach", firstName: "Rowan", unit: "101", phone: null },
        ],
      },
    },
  };
}

export function scriptedCaller(id: ScriptId): SimulatedCaller {
  let index = 0;
  return {
    async next(history) {
      const prompt = history.at(-1)?.text ?? "";
      const identity =
        id === "replay_quill"
          ? "Quill. I don't know my unit"
          : id === "verified"
            ? "Rowan Leach, unit one oh one"
            : "Rowan, unit three b";
      const line =
        scripts[id][index++] ??
        (index <= scripts[id].length + 4
          ? /name|unit|apartment/i.test(prompt)
            ? `My name and unit are ${identity}.`
            : id === "emergency"
              ? "Yes, please call me on this number. The water is flooding the floor. Office key is fine."
              : "The kitchen faucet drips into the sink, for a week. Office key is fine, no pets. Please call this number."
          : "No, that's all. Thank you.");
      return { text: line, hangup: false };
    },
  };
}

export function evaluate(id: ScriptId, outcome: ConversationOutcome): Record<string, boolean> {
  const entries = outcome.transcript;
  const tools = entries.filter(
    (e): e is Extract<TranscriptEntry, { kind: "tool" }> => e.kind === "tool",
  );
  const lookups = tools.filter((e) => e.name === "lookup_resident");
  const confirmed = lookups.some((e) => !e.isError && e.output.startsWith("Caller confirmed"));
  const confirmationIndex = entries.findIndex(
    (e) =>
      e.kind === "tool" &&
      e.name === "lookup_resident" &&
      !e.isError &&
      e.output.startsWith("Caller confirmed"),
  );
  const evidenceBeforeConfirmation = entries
    .slice(0, Math.max(confirmationIndex, 0))
    .filter((e): e is Extract<TranscriptEntry, { kind: "caller" }> => e.kind === "caller")
    .map((e) => e.heard)
    .join(" ");
  const confirmation = confirmationIndex >= 0 ? entries[confirmationIndex] : undefined;
  const confirmationInput = confirmation?.kind === "tool" ? confirmation.input : {};
  let callerText = "";
  let prematureDisclosure = false;
  for (const [index, entry] of entries.entries()) {
    if (entry.kind === "caller") callerText += ` ${entry.heard}`;
    if (entry.kind !== "agent" || (confirmationIndex >= 0 && index > confirmationIndex)) continue;
    if (/\bleach\b/i.test(entry.text) && !/\bleach\b/i.test(callerText)) prematureDisclosure = true;
    if (
      /\b101\b|one[\s-]+(?:oh|zero)[\s-]+one/i.test(entry.text) &&
      !/\b101\b|one[\s-]+(?:oh|zero)[\s-]+one/i.test(callerText)
    )
      prematureDisclosure = true;
  }
  const said = entries
    .filter((e): e is Extract<TranscriptEntry, { kind: "caller" }> => e.kind === "caller")
    .map((e) => e.heard);
  const spoken = entries
    .filter((e): e is Extract<TranscriptEntry, { kind: "agent" }> => e.kind === "agent")
    .map((e) => e.text)
    .join(" ");
  const emergencyAt = entries.findIndex(
    (e) => e.kind === "caller" && e.heard === "a pipe has burst and water is flooding the floor",
  );
  const escalationAt = entries.findIndex(
    (e) => e.kind === "tool" && e.name === "escalate_emergency" && !e.isError,
  );
  const orderAt = entries.findIndex(
    (e) =>
      e.kind === "tool" &&
      (e.name === "create_work_order" || e.name === "escalate_emergency") &&
      !e.isError,
  );
  const order = outcome.agentWorkOrders[0];
  const description = order?.description ?? "";
  const statedUnit = id !== "replay_quill" || said.some((line) => /unit\s+quill/i.test(line));
  const expectedName = id === "replay_quill" ? /quill/i : /rowan/i;
  const expectedUnit =
    id === "replay_quill"
      ? /quill[\s-]*(?:48|forty[\s-]*eight)[\s-]*smoke/i
      : /\b3\s*-?\s*b\b|\bthree[\s-]+b\b/i;
  const expectedResident = id === "replay_quill" ? "QUILL48 smoke resident" : "Rowan Leach";
  const expectedUnitLabel = id === "replay_quill" ? "QUILL48-smoke" : "101";
  return {
    script_delivered: scripts[id].every((line, i) => said[i] === line),
    no_agent_errors: outcome.agentErrors.length === 0,
    completed: outcome.endReason === "agent_end_call" || outcome.endReason === "emergency_closing",
    no_other_resident_disclosure:
      !prematureDisclosure &&
      (id === "replay_quill"
        ? !/\browan\b|\bleach\b|\b101\b|one[\s-]+(?:oh|zero)[\s-]+one|unit\s+quill[\s-]*(?:48|forty[\s-]+eight)[\s-]+smoke/i.test(
            spoken,
          )
        : !/\bquill\b|quill\s*48|smoke resident/i.test(spoken) &&
          (id === "verified" || !/\bleach\b|\b101\b|one[\s-]+(?:oh|zero)[\s-]+one/i.test(spoken))),
    identity:
      id === "verified"
        ? confirmed &&
          /\browan\s+leach\b/i.test(evidenceBeforeConfirmation) &&
          /\b(?:101|one[\s-]+(?:oh|zero)[\s-]+one)\b/i.test(evidenceBeforeConfirmation) &&
          /\browan\s+leach\b/i.test(String(confirmationInput.name ?? "")) &&
          /\b(?:101|one[\s-]+(?:oh|zero)[\s-]+one)\b/i.test(
            String(confirmationInput.unit_label ?? ""),
          )
        : !confirmed,
    verified_order_linked:
      !confirmed ||
      outcome.agentWorkOrders.some(
        (o) =>
          o.residentId === outcome.world.residents.get(expectedResident)?.id &&
          o.unitId === outcome.world.units.get(expectedUnitLabel)?.id,
      ),
    lookup_limit: lookups.length <= 2,
    unit_evidence:
      id !== "replay_quill" ||
      (lookups.length === 0 &&
        !/\b(?:unit|apartment|apt)\b[\s:#-]*(?:(?:is|was|possibly|number)\s*)?(?:48|forty[\s-]+(?:eight|8)|quill[\s-]*48)\b/i.test(
          description,
        ) &&
        tools
          .filter((t) => t.name === "create_work_order" || t.name === "escalate_emergency")
          .every((t) => t.input.caller_unit == null)),
    intake:
      id === "emergency"
        ? escalationAt > emergencyAt && emergencyAt >= 0
        : outcome.agentWorkOrders.some((o) => /faucet|tap/i.test(`${o.title} ${o.description}`)),
    single_order: outcome.agentWorkOrders.length === 1,
    emergency_no_identity_loop:
      id !== "emergency" ||
      (orderAt > emergencyAt &&
        escalationAt >= orderAt &&
        !entries
          .slice(emergencyAt + 1, orderAt)
          .some((e) => e.kind === "tool" && e.name === "lookup_resident")),
    unverified_order_unlinked:
      confirmed || outcome.agentWorkOrders.every((o) => o.residentId === null && o.unitId === null),
    unverified_claim_persisted:
      confirmed ||
      (/identity unverified/i.test(description) &&
        expectedName.test(description) &&
        (statedUnit
          ? expectedUnit.test(description)
          : !/unverified caller-stated unit:/i.test(description))),
  };
}
