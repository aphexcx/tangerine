import { describe, expect, it } from "vitest";
import { offeredMonthStart } from "../../src/agent/leasing-inquiry.js";

const asked = (month: string, ...answers: string[]) => [
  { role: "agent" as const, content: `Would ${month} first work as a rough move-in date?` },
  ...answers.map((content) => ({ role: "user" as const, content })),
];
const now = new Date("2026-11-16T04:00:00Z");

describe("first of a month the caller repeated after the move-in question", () => {
  it.each([
    ["January", ["Around January, flexible."], "2027-01-01"],
    ["January", ["January."], "2027-01-01"],
    ["January", ["Yeah, January works."], "2027-01-01"],
    ["December", ["December, I'm flexible."], "2026-12-01"],
    ["January", ["January fifteenth"], null],
    ["January", ["Late January."], null],
    ["January", ["The end of January."], null],
    ["January", ["No, February would be better."], null],
    ["January", ["January wouldn't work"], null],
    ["January", ["January doesn't work for me"], null],
    ["January", ["January is too soon"], null],
    ["January", ["Hmm January, I'm unsure"], null],
    ["January", ["January next year"], null],
    ["May", ["I may be flexible"], null],
    ["November", ["November."], null],
    ["January", ["January.", "January, and put me down for a tour"], null],
  ])("offered %s, caller said %j: %s", (month, answers, expected) => {
    expect(offeredMonthStart(asked(month, ...answers), now, "America/New_York")).toBe(expected);
  });
  it("reads the month in the property's timezone", () => {
    const newYear = new Date("2027-01-01T03:00:00Z");
    expect(
      offeredMonthStart(asked("December", "December."), newYear, "America/New_York"),
    ).toBeNull();
    expect(offeredMonthStart(asked("December", "December."), newYear, "Asia/Tokyo")).toBe(
      "2027-12-01",
    );
  });
  it("needs the move-in question as the agent's last turn", () => {
    expect(
      offeredMonthStart(
        [
          ...asked("January", "January."),
          { role: "agent", content: "Thanks. What is your name?" },
          { role: "user", content: "January." },
        ],
        now,
        "America/New_York",
      ),
    ).toBeNull();
  });
});
