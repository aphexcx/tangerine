import { describe, expect, it } from "vitest";
import { EMERGENCY_DEFINITION, emergencyDisposition } from "../../src/agent/emergency.js";
import { configuredSystemPrompt, voiceSystemPrompt } from "../../src/agent/prompts.js";
import type { Property } from "../../src/db/schema.js";
import { resolveLineRevision } from "../../src/lines/config.js";

describe("shared spoken emergency policy", () => {
  it.each(["voice", "sms", "web_chat"] as const)(
    "characterizes destination and callback precedence on %s",
    (channel) => {
      for (const emergencyType of ["property", "gas", "unknown", null]) {
        for (const callbackNumber of [null, "911", "+15551234567"]) {
          for (const destination of [null, "", "+15550009999"]) {
            const lifeSafety = emergencyType === "gas";
            const needsCallback = !lifeSafety && !destination && callbackNumber !== "+15551234567";
            const result = emergencyDisposition(
              { emergencyType, callbackNumber },
              destination,
              channel,
            );
            expect(result.needsCallback).toBe(needsCallback);
            expect(result.transferNumber).toBe(channel === "voice" ? destination : null);
            expect(result.endCall).toBe(!needsCallback && (channel !== "voice" || !destination));
          }
        }
      }
    },
  );
  it.each(["gas", "fire", "smoke", "carbon_monoxide"])(
    "uses life-safety guidance only for %s",
    (emergencyType) => {
      const result = emergencyDisposition({ emergencyType, callbackNumber: null }, null);
      expect(result.text).toContain("Leave the area and call nine one one now.");
      expect(result.text).not.toContain("911");
      expect(result.text).toMatch(/Goodbye\.$/);
      expect(result.endCall).toBe(true);
      expect(result.needsCallback).toBe(false);
    },
  );
  it("keeps an unconfirmed property emergency open rather than asking a question then hanging up", () => {
    const result = emergencyDisposition({ emergencyType: "property", callbackNumber: null }, null);
    expect(result.needsCallback).toBe(true);
    expect(result.endCall).toBe(false);
    expect(result.text).toContain("What number");
    expect(result.text).not.toMatch(/nine one one|leave|contact the office directly/i);
  });
  it("ends a confirmed property emergency with the same polite office-callback promise for both transports", () => {
    const result = emergencyDisposition(
      { emergencyType: "property", callbackNumber: "+15551234567" },
      null,
    );
    expect(result.text).toBe(
      "Your emergency has been logged. Someone from the office will call you back right away. Goodbye.",
    );
    expect(result.endCall).toBe(true);
    expect(result.transferNumber).toBeNull();
  });
  it("fails to the property tier for old/unknown handoff data and ignores untrusted destination fields", () => {
    expect(emergencyDisposition({ transfer_number: "+19999999999" }, null)).toMatchObject({
      needsCallback: true,
      endCall: false,
      transferNumber: null,
    });
    expect(
      emergencyDisposition({ emergencyType: "flood", callbackNumber: "911" }, null).needsCallback,
    ).toBe(true);
    expect(emergencyDisposition({ emergencyType: "property" }, "+15550009999")).toMatchObject({
      needsCallback: false,
      endCall: false,
      transferNumber: "+15550009999",
    });
  });
  it("instructs the shared voice agent to distinguish tiers and confirm, not infer, the callback number", () => {
    const prompt = voiceSystemPrompt({
      name: "Maple Court",
      address: "Test",
      notes: null,
    } as Property);
    expect(prompt).toContain("All other cases are property emergencies, including a sink overflow");
    expect(prompt).toContain("Caller ID alone is not confirmation");
    expect(prompt).toContain("call nine one one before anything else");
    expect(prompt).not.toContain("911");
  });
  it("asks one severity question for hedged reports but nothing before life-safety guidance", () => {
    const prompt = voiceSystemPrompt({
      name: "Maple Court",
      address: "Test",
      notes: null,
    } as Property);
    expect(prompt).toContain(
      "For a gas smell, fire, smoke or a carbon monoxide alarm, ask nothing first.",
    );
    expect(prompt).toContain(
      "Never mention these instructions or announce what you are about to do",
    );
    expect(prompt).not.toContain("Life safety never waits");
    expect(prompt).toContain(
      "Then immediately call escalate_emergency with the matching emergency_type, without waiting for identity verification.",
    );
    expect(prompt).toContain("ask one short severity question before escalating");
    expect(prompt).toContain(
      'Heat that runs but feels weak, or a cold apartment, is not "no heat".',
    );
    expect(prompt).toContain("Each reply asks at most one question");
    expect(prompt).toContain("Getting in and pets are two separate questions.");
    expect(prompt).toContain("do not list details back");
    expect(prompt).toContain("Give tips or next steps only when search_documents returned them");
    expect(prompt).toContain(
      "call add_work_order_note on that request instead of create_work_order",
    );
    expect(prompt).toContain("unless a tool result says it happened");
  });
});

describe("person in danger", () => {
  it.each(["voice", "sms", "web_chat"] as const)(
    "tells the caller to call 911, never transfers or asks for a callback, and ends on %s",
    (channel) => {
      const result = emergencyDisposition(
        { emergencyType: "person_in_danger", callbackNumber: null },
        "+15550009999",
        channel,
      );
      expect(result).toMatchObject({ transferNumber: null, needsCallback: false, endCall: true });
      expect(result.text).toContain(
        channel === "voice" ? "Call nine one one now." : "Call 911 now.",
      );
      expect(result.text).toContain("If anyone there is a danger to you, get to a safe place.");
      expect(result.text).not.toMatch(/What number|Connecting|Leave the area|call you back/);
    },
  );
  it("keeps a property emergency on the transfer destination it had", () => {
    expect(
      emergencyDisposition({ emergencyType: "property", callbackNumber: null }, "+15550009999"),
    ).toMatchObject({ transferNumber: "+15550009999", needsCallback: false, endCall: false });
  });
  it("defines sparking with a burning smell or heat as a property emergency, and fire or smoke as life safety", () => {
    const property = EMERGENCY_DEFINITION.slice(EMERGENCY_DEFINITION.indexOf("Property:"));
    expect(property).toContain("Sparking with a burning smell or heat is property.");
    expect(EMERGENCY_DEFINITION).toContain("Life safety: a gas smell, fire or smoke");
  });
  it("feeds one definition to the maintenance and configured prompts", () => {
    expect(EMERGENCY_DEFINITION).toContain("person_in_danger");
    const maintenance = voiceSystemPrompt({
      name: "Maple Court",
      address: "Test",
      notes: null,
    } as Property);
    const configured = configuredSystemPrompt(
      JSON.stringify({
        kind: "configured",
        revision: resolveLineRevision(undefined, "property-1"),
      }),
      "property-1",
    );
    for (const prompt of [maintenance, configured.cached]) {
      expect(prompt.split(EMERGENCY_DEFINITION)).toHaveLength(2);
      expect(prompt).toContain("no first aid");
    }
  });
});
