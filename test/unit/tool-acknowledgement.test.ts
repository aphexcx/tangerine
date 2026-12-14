import { describe, expect, it } from "vitest";
import {
  describesFireRisk,
  EMERGENCY_ACKNOWLEDGEMENT,
  emergencyAcknowledgement,
  FIRE_SAFETY_NOTICE,
  FIRST_HOLD_PHRASE_MS,
  HOLD_PHRASES,
  HoldLineFilter,
  SECOND_HOLD_PHRASE_MS,
  SERVER_ACKNOWLEDGEMENTS,
} from "../../src/agent/speech.js";

describe("hold phrases", () => {
  it("are two different plain phrases, each due 5 seconds after the last sound", () => {
    expect(HOLD_PHRASES.map((kind) => SERVER_ACKNOWLEDGEMENTS[kind])).toEqual([
      "One moment.",
      "Still working on that.",
    ]);
    expect(FIRST_HOLD_PHRASE_MS).toBe(5000);
    expect(SECOND_HOLD_PHRASE_MS).toBe(5000);
  });
});

describe("model-written holding lines", () => {
  const heard = (deltas: readonly string[]) => {
    const filter = new HoldLineFilter();
    return deltas.map((delta) => filter.push(delta)).join("") + filter.flush();
  };

  it.each([
    [["One moment."], ""],
    [["Let me ", "check on that."], ""],
    [["Sure, one ", "moment. "], ""],
    [["Give me a moment."], ""],
    [["Just a moment please."], ""],
    [["Let me check."], ""],
    [["One moment"], ""],
    [["Let me check on that. ", "Your rent is eighteen fifty."], "Your rent is eighteen fifty."],
    [["Sure. One moment. ", "It is open."], "Sure. It is open."],
  ] as const)("drops the holding line in %j", (deltas, expected) => {
    expect(heard(deltas)).toBe(expected);
  });

  it.each([
    [["Let me get your name first."]],
    [["Sure, I can help with that."]],
    [["Okay."]],
    [["One more question: what is your unit?"]],
    [["A two bedroom is eighteen fifty a month."]],
    [["Thanks, John. ", "Let me check on that soon."]],
  ] as const)("keeps an answer in %j", (deltas) => {
    expect(heard(deltas)).toBe(deltas.join(""));
  });

  it("passes an answer through as soon as it cannot be a holding line", () => {
    const filter = new HoldLineFilter();
    expect(filter.push("Sure")).toBe("");
    expect(filter.push(", I can")).toBe("Sure, I can");
    expect(filter.push(" help")).toBe(" help");
    expect(filter.push("A two")).toBe("A two");
  });
});

describe("emergency acknowledgement", () => {
  it.each([
    ["property", false, EMERGENCY_ACKNOWLEDGEMENT],
    ["property", true, null],
    ["gas", false, null],
    ["fire", false, null],
    ["smoke", false, null],
    ["carbon_monoxide", false, null],
    ["person_in_danger", false, null],
  ] as const)("for %s with an earlier emergency %s says %j", (type, logged, expected) => {
    expect(emergencyAcknowledgement(type, logged)).toBe(expected);
  });

  it("is a sentence, not a hold phrase, and claims nothing is logged yet", () => {
    expect(Object.values(SERVER_ACKNOWLEDGEMENTS)).not.toContain(EMERGENCY_ACKNOWLEDGEMENT);
    expect(EMERGENCY_ACKNOWLEDGEMENT).not.toMatch(/\b(?:logged|saved|recorded|filed|moment)\b/i);
  });
});

describe("fire risk in the caller's words", () => {
  it.each([
    "The outlet is sparking and there is a burning smell.",
    "Sparks came out of the wall.",
    "It smells smoky in the hallway.",
    "There is smoke coming from the dryer.",
    "I saw a flame behind the stove.",
    "I think something is on fire.",
    "The wall plate looks scorched.",
    "The plug melted.",
    "The breaker panel is really hot.",
    "My microwave is heating up and won't stop.",
    "The cord is warm to the touch.",
    "Yeah. Electrical issue.",
    "The wiring in the ceiling is buzzing.",
    "No sparks, I think.",
  ])("finds fire risk in %j", (text) => {
    expect(describesFireRisk(text)).toBe(true);
  });

  it.each([
    "A pipe burst under my sink and water is pouring everywhere.",
    "Water is pouring through my kitchen ceiling and the floor is flooding.",
    "My front door lock is broken and I can't lock it.",
    "There is no hot water.",
    "The heat is not working and it is freezing.",
    "Yes. All three.",
  ])("finds no fire risk in %j", (text) => {
    expect(describesFireRisk(text)).toBe(false);
  });

  it("keeps the fire safety sentence plain and separate from the other server phrases", () => {
    expect(FIRE_SAFETY_NOTICE).toBe("If you see flames or smoke, leave and call 911.");
    expect(Object.values(SERVER_ACKNOWLEDGEMENTS)).not.toContain(FIRE_SAFETY_NOTICE);
  });
});
