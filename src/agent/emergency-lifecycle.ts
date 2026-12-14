export const states = ["clear", "pending"] as const;
export type State = (typeof states)[number];
export const events = ["callback_required", "callback_not_required"] as const;
export type Event = (typeof events)[number];

export const description =
  "The persisted callback barrier is recomputed after every emergency escalation, including repeated escalations. It is not the disposition: voice recovery recomputes from the saved handoff and the current provider destination, while text recovery reads this flag. A clear barrier does not by itself imply that the call ends or transfers.";

export const transitions: readonly { from: State; event: Event; to: State }[] = [
  { from: "clear", event: "callback_required", to: "pending" },
  { from: "clear", event: "callback_not_required", to: "clear" },
  { from: "pending", event: "callback_required", to: "pending" },
  { from: "pending", event: "callback_not_required", to: "clear" },
];

export function transition(
  state: State,
  event: Event,
):
  | { ok: true; to: State }
  | { ok: false; reason: { code: "invalid_transition"; message: string } } {
  const match = transitions.find((item) => item.from === state && item.event === event);
  return match
    ? { ok: true, to: match.to }
    : {
        ok: false,
        reason: {
          code: "invalid_transition",
          message: `Cannot ${event} emergency callback in ${state}.`,
        },
      };
}

export function allowedEvents(state: State): Event[] {
  return transitions.filter((item) => item.from === state).map((item) => item.event);
}

export const EMERGENCY_TYPES = [
  "person_in_danger",
  "gas",
  "fire",
  "smoke",
  "carbon_monoxide",
  "property",
] as const;
export type EmergencyType = (typeof EMERGENCY_TYPES)[number];

export function isLifeSafety(value: unknown): value is Exclude<EmergencyType, "property"> {
  return (
    value === "person_in_danger" ||
    value === "gas" ||
    value === "fire" ||
    value === "smoke" ||
    value === "carbon_monoxide"
  );
}

export function safetyInstruction(value: unknown, channel: "voice" | "sms" | "web_chat"): string {
  const voice = channel === "voice";
  if (value === "person_in_danger")
    return voice
      ? "Call nine one one now. If anyone there is a danger to you, get to a safe place. "
      : "Call 911 now. If anyone there is a danger to you, get to a safe place. ";
  if (!isLifeSafety(value)) return "";
  return voice
    ? "Leave the area and call nine one one now. "
    : "Call 911 now. Leave the area if it is safe. ";
}

export function emergencyDisposition(
  data: Record<string, unknown> | null,
  transferNumber: string | null,
  channel: "voice" | "sms" | "web_chat" = "voice",
) {
  const lifeSafety = isLifeSafety(data?.emergencyType);
  const safety = safetyInstruction(data?.emergencyType, channel);
  const destination = data?.emergencyType === "person_in_danger" ? null : transferNumber;
  const callbackConfirmed =
    typeof data?.callbackNumber === "string" && /^\+[1-9]\d{6,14}$/.test(data.callbackNumber);
  const needsCallback = !lifeSafety && !destination && !callbackConfirmed;
  if (channel !== "voice") {
    const text = lifeSafety
      ? `${safety}I have logged this as an emergency.`
      : needsCallback
        ? "I have logged this as an emergency. What number should the office call you back on?"
        : "The office will call you back shortly. I have logged this as an emergency.";
    return { text, transferNumber: null, needsCallback, endCall: !needsCallback };
  }
  const text = destination
    ? `${safety}Connecting you to the emergency line now.`
    : needsCallback
      ? "Your emergency has been logged. What number should the office call you back on?"
      : lifeSafety
        ? `${safety}Your emergency has been logged. Goodbye.`
        : "Your emergency has been logged. Someone from the office will call you back right away. Goodbye.";
  return {
    text,
    transferNumber: destination,
    needsCallback,
    endCall: !needsCallback && !destination,
  };
}
