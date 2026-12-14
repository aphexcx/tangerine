import { describe, expect, it } from "vitest";
import { callerAddedWords } from "../../src/retell/session.js";

const caller = (...content: string[]) =>
  content.map((text) => ({ role: "user" as const, content: text }));

describe("callerAddedWords", () => {
  it.each([
    ["1850", "1,850"],
    ["two bedroom", "two-bedroom"],
    ["two bedroom", "Two Bedroom."],
    ["is a two bedroom 1850", "Is a two-bedroom $1,850?"],
    ["for a two bedroom", "four a two bedroom"],
    ["what does it cost", "what does it cost"],
    ["two bedroom please", "two bedroom"],
    ["ok", "okay"],
    ["two bedroom ok", "Two bedroom, okay."],
    ["1850", "eighteen fifty"],
    ["is it 1850", "Is it eighteen fifty?"],
    ["Is it not?", "Is it not? No."],
    ["How much is a two bedroom?", "How much is a two-bedroom? Hello?"],
  ])("does not count a revision of %j to %j", (before, after) => {
    expect(callerAddedWords(caller(before), caller(after))).toBe(false);
  });

  it.each([
    ["How much is a two bedroom?", "How much is a two bedroom? And a"],
    ["How much is a two bedroom?", "How much is a two-bedroom? Hello? Hello?"],
    ["1850", "1,850 or less"],
    ["Hello?", "Hello? Hello? Hello?"],
    ["wait", "wait wait wait"],
    ["Is it not?", "Is it not? No, no."],
    ["two bedroom", "two bedroom, any studios"],
  ])("counts %j growing to %j", (before, after) => {
    expect(callerAddedWords(caller(before), caller(after))).toBe(true);
  });

  it("counts a new caller turn and ignores the agent's words", () => {
    const before = [...caller("Two bedroom?"), { role: "agent" as const, content: "One moment." }];
    expect(callerAddedWords(before, [...before, ...caller("Are you there?")])).toBe(true);
    expect(
      callerAddedWords(before, [
        ...caller("Two bedroom?"),
        { role: "agent" as const, content: "One moment. Still working on that." },
      ]),
    ).toBe(false);
  });
});
