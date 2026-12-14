import { describe, expect, it } from "vitest";
import { dialTwiml, hangupTwiml, relayTwiml } from "../../src/twilio/twiml.js";

describe("TwiML speech", () => {
  it("says the emergency number in words in a closing", () => {
    expect(hangupTwiml("Call 911 now. Goodbye.")).toContain(
      "<Say>Call nine one one now. Goodbye.</Say>",
    );
    expect(dialTwiml("Call 9-1-1 now.", "+18435550104")).toContain(
      "<Say>Call nine one one now.</Say>",
    );
  });

  it("says the emergency number in words in a greeting and keeps the dialed number", () => {
    const xml = relayTwiml({
      publicBaseUrl: "https://example.test",
      callId: "call_1",
      token: "token",
      welcomeGreeting: "If this is an emergency, call 911.",
      actionPath: "/twilio/voice/action",
    });
    expect(xml).toContain('welcomeGreeting="If this is an emergency, call nine one one."');
    expect(dialTwiml("Connecting you now.", "+18435550104")).toContain("<Dial>+18435550104</Dial>");
  });
});
