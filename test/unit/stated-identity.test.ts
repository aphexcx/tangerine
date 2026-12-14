import { describe, expect, it } from "vitest";
import { statedIdentityInTurns } from "../../src/agent/tools.js";
import { STATED_IDENTITY_CALLS } from "../fixtures/stated-identity-calls.js";

describe("caller-stated identity in earlier turns", () => {
  it.each([
    [["Hey. Uh, this is Robert, unit one zero one."], "Robert", "101"],
    [["Hey. Uh, this is Sam, unit three C."], "Sam", "3C"],
    [["This is Dana Reyes in unit 2B."], "Dana Reyes", "2B"],
    [["Hi, it's Jane Doe from apartment 4B, and the sink overflowed."], "Jane Doe", "4B"],
    [["My name is, uh, Priya. Apt. 12-A."], "Priya", "12-A"],
    [["I'm in unit fourteen."], null, "14"],
    [["Yeah. Electrical issue.", "Yes. All three."], null, null],
    [["The AC unit is sparking and this is urgent."], null, null],
    [["This is unit 3C calling."], null, "3C"],
    [["this is Sam, unit three C", "Sorry, it's Samuel Okafor, unit 3C."], "Samuel Okafor", "3C"],
    [["I'm Sam Okafor in unit 3C."], "Sam Okafor", "3C"],
    [["I am Dana Reyes, apartment 2B, and water is everywhere."], "Dana Reyes", "2B"],
    [["It's Monday and the heat is out."], null, null],
    [["It's Christmas, and the furnace died."], null, null],
    [["I'm American."], null, null],
    [["I am Canadian, by the way."], null, null],
    [["I'm Robert."], null, null],
    [["It's Monday, unit 4B has no heat."], null, "4B"],
    [["It's Christmas Eve in unit 12 and the pipes burst."], null, "12"],
    [["I'm American, apartment 7."], null, "7"],
    [["It's Saturday. This is Lee Park."], "Lee Park", null],
    [["My name is Jane, unit 5.", "It's January and the heat is off in unit 5."], "Jane", "5"],
    [["This is Dana Reyes.", "I'm Mexican, I live in unit 2B."], "Dana Reyes", "2B"],
    [["It's Thanksgiving tomorrow.", "I'm Sam, unit 3C."], "Sam", "3C"],
    [["My name is April Jones, unit 4."], "April Jones", "4"],
    [["This is June."], "June", null],
    [["This is June, unit 4."], "June", "4"],
    [["My name is May."], "May", null],
    [["My name's August Lee, apartment 2B."], "August Lee", "2B"],
    [["This is German Lopez in unit 7."], "German Lopez", "7"],
    [["This is Saturday and nobody came."], null, null],
    [["This is Christmas Eve and the heat is out in unit 12."], null, "12"],
    [["It's June and the AC is out in unit 5."], null, "5"],
    [["I'm German, unit 3."], null, "3"],
    [["This is Robert in at one zero one"], "Robert", "101"],
    [["This is Robert In at one zero one."], "Robert", "101"],
    [["This is Robert, unit one oh one."], "Robert", "101"],
    [["My name is Robert in it two one two."], "Robert", "212"],
    [["My name is Robert in it two twelve."], "Robert", "212"],
    [["This is Robert in at 101."], "Robert", "101"],
    [["This is Robert, unit one hundred one."], "Robert", "101"],
    [["This is Dana, unit two B."], "Dana", "2B"],
    [["This is Robert in at five."], "Robert", null],
    [["I'm in at one zero one."], null, null],
    [["I'm calling in at one zero one."], null, null],
    [["Robert in at one zero one."], null, null],
    [["This is Robert, unit 101.", "Sorry, unit one zero two."], "Robert", "102"],
    [["This is Sarah, in at ten thirty tomorrow"], "Sarah", "1030"],
    [["This is Sarah in at 1030 tomorrow."], "Sarah", "1030"],
    [["This is Sarah, in at 10:30."], "Sarah", "10"],
    [["This is Sarah in at one zero one tomorrow morning."], "Sarah", "101"],
    [["This is Sarah in at one thirty p.m."], "Sarah", "130"],
    [["This is Robert, unit 101. The leak is coming from unit 204"], "Robert", "204"],
    [["This is Robert, unit 101.", "The leak is coming from unit 204."], "Robert", "204"],
    [["The leak is coming from unit 204.", "I live in unit 101."], null, "101"],
    [["I'm calling from unit 7, my neighbor in unit 8 has no heat."], null, "8"],
    [["Water is coming through the ceiling from unit 204."], null, "204"],
    [["The heat is out in unit 12.", "It is also out in unit 14."], null, "14"],
    [["This is Robert's wife, Ann."], null, null],
    [["This is Anna's mother."], null, null],
    [["This is Dr. Lee's assistant."], null, null],
    [["This is Dr. Lee."], null, null],
    [["This is Mr. Garcia."], null, null],
    [["This is Doctor Lee's assistant."], null, null],
    [["My name is Mrs Patel, unit 12"], "Mrs Patel", "12"],
    [["This is Professor Kim"], "Professor Kim", null],
    [["This is Ms Okafor."], "Ms Okafor", null],
    [["This is Robert's wife, Ann, unit 101."], null, "101"],
    [["This is Anna's mother.", "My name is Beth Cole."], "Beth Cole", null],
  ] as const)("reads %j as name %j and unit %j", (turns, name, unit) => {
    expect(statedIdentityInTurns(turns)).toEqual({ name, unit });
  });
});

describe("caller-stated identity across whole calls", () => {
  it("covers at least 60 calls", () => {
    expect(STATED_IDENTITY_CALLS.length).toBeGreaterThanOrEqual(60);
  });

  it.each(STATED_IDENTITY_CALLS.map(({ turns, name, unit }) => [turns, name, unit] as const))(
    "reads %j as name %j and unit %j",
    (turns, name, unit) => {
      expect(statedIdentityInTurns(turns)).toEqual({ name, unit });
    },
  );
});
