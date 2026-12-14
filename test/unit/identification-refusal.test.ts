import { describe, expect, it } from "vitest";
import { declinedIdentification } from "../../src/agent/custom-message-store.js";
import { SERVER_ACKNOWLEDGEMENTS } from "../../src/agent/speech.js";

const refusal = (question: string, answer = "No.") => [
  { role: "agent", content: question },
  { role: "caller", content: answer },
];

describe("identification refusal after a server acknowledgement", () => {
  it("counts a bare no to the plain question", () => {
    expect(declinedIdentification(refusal("May I have your name and unit?"))).toBe(true);
  });
  it.each(Object.values(SERVER_ACKNOWLEDGEMENTS))(
    "counts a bare no after %j",
    (acknowledgement) => {
      expect(
        declinedIdentification(refusal(`${acknowledgement} May I have your name and unit?`)),
      ).toBe(true);
    },
  );
  it("counts a bare no after consecutive acknowledgements", () => {
    expect(
      declinedIdentification(
        refusal(
          `${SERVER_ACKNOWLEDGEMENTS.filler} ${SERVER_ACKNOWLEDGEMENTS.stillWorking} May I have your name?`,
        ),
      ),
    ).toBe(true);
  });
  it.each([
    "Great. May I have your name and unit?",
    "Sure thing, one moment. May I have your name and unit?",
    "Sure, one moment. Thanks. May I have your name and unit?",
    "May I have your name and unit? One moment.",
    "Sure, one moment.",
    "\u017Fure, one moment. May I have your name and unit?",
  ])("does not count a bare no after other text: %j", (question) => {
    expect(declinedIdentification(refusal(question))).toBe(false);
  });
  it("still requires a bare no", () => {
    expect(
      declinedIdentification(refusal("One moment. May I have your name?", "No, it is Sam.")),
    ).toBe(false);
  });
});
