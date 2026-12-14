import { describe, expect, it } from "vitest";
import {
  ANSWER_MIN_WORDS,
  answersCaller,
  FIRE_SAFETY_NOTICE,
  SpeechNormalizer,
  speakable,
  withoutServerAcknowledgements,
  writtenSpeech,
} from "../../src/agent/speech.js";

function stream(parts: string[]): string {
  const normalizer = new SpeechNormalizer();
  return parts.map((part) => normalizer.push(part)).join("") + normalizer.flush();
}

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

const SAMPLES = [
  "Call us at 843-555-0104 or (843) 555-0104, or text +18435550104.",
  "The tech arrives at 9:40 PM, or 9:05am at the latest; we close at 12:30.",
  "Unit 4B on the 21st floor, near B4 and 12C.",
  "The fee is $50, plus $12.50 for parts, and $1 for the call.",
  "It's 80 degrees and set to 2.5 on the dial.",
  "We're open 9-5, or 9 - 5 on weekends, 1st 2nd 3rd 11th.",
  "Order 1,200 filters for 2026 by the 3rd.",
  "Ticket 1,234,567,890 is closed (see note 4).",
  "Call 555-0104 x12 between 8:00 and 10:15.",
  "+1 (843) 555 0199 is the after-hours line.",
  "No digits here, just words.",
  "($5) or +5, then 105 and 999,999,999.",
];

describe("speakable", () => {
  it.each([
    ["+18435550104", "eight four three, five five five, zero one zero four"],
    ["843-555-0104", "eight four three, five five five, zero one zero four"],
    ["(843) 555-0104", "eight four three, five five five, zero one zero four"],
    ["843 555 0104", "eight four three, five five five, zero one zero four"],
    ["555-0104", "five five five, zero one zero four"],
    ["8435550104", "eight four three, five five five, zero one zero four"],
    ["18435550104", "eight four three, five five five, zero one zero four"],
    ["1-843-555-0104", "eight four three, five five five, zero one zero four"],
    ["+1 (843) 555-0104", "eight four three, five five five, zero one zero four"],
    ["+44 20 7946 0000", "four four, two zero, seven nine four six, zero zero zero zero"],
  ])("speaks phone number %s digit by digit", (input, expected) => {
    expect(speakable(input)).toBe(expected);
  });

  it.each([
    ["Leave now and call 911.", "Leave now and call nine one one."],
    ["Call 9-1-1 right away.", "Call nine one one right away."],
    ["Call 9 1 1 now.", "Call nine one one now."],
    ["Dial 311 for the city.", "Dial three one one for the city."],
    ["It costs 9115 dollars.", "It costs nine thousand one hundred fifteen dollars."],
  ])("speaks dialing codes in %s digit by digit", (input, expected) => {
    expect(speakable(input)).toBe(expected);
  });

  it("streams nine one one split at every point", () => {
    const text = "Leave the area and call 9-1-1 now.";
    for (let i = 0; i <= text.length; i++) {
      const n = new SpeechNormalizer();
      expect(n.push(text.slice(0, i)) + n.push(text.slice(i)) + n.flush()).toBe(
        "Leave the area and call nine one one now.",
      );
    }
  });

  it("keeps text outside a phone token", () => {
    expect(speakable("(call 843-555-0104)")).toBe(
      "(call eight four three, five five five, zero one zero four)",
    );
  });

  it.each([
    ["9:40", "nine forty"],
    ["9:05", "nine oh five"],
    ["9:00", "nine"],
    ["12:30", "twelve thirty"],
    ["9:40 PM", "nine forty PM"],
    ["9:40PM", "nine forty PM"],
  ])("speaks time %s", (input, expected) => {
    expect(speakable(input)).toBe(expected);
  });

  it.each([
    ["$50", "fifty dollars"],
    ["$1", "one dollar"],
    ["$12.50", "twelve dollars and fifty cents"],
    ["$1,200", "one thousand two hundred dollars"],
    ["$0.75", "seventy five cents"],
    ["$3.00", "three dollars"],
  ])("speaks money %s", (input, expected) => {
    expect(speakable(input)).toBe(expected);
  });

  it.each([
    ["1st", "first"],
    ["2nd", "second"],
    ["3rd", "third"],
    ["4th", "fourth"],
    ["11th", "eleventh"],
    ["12th", "twelfth"],
    ["21st", "twenty first"],
    ["40th", "fortieth"],
    ["100th", "one hundredth"],
    ["999th", "nine hundred ninety ninth"],
  ])("speaks ordinal %s", (input, expected) => {
    expect(speakable(input)).toBe(expected);
  });

  it.each([
    ["2.5", "two point five"],
    ["0.75", "zero point seven five"],
    ["9-5", "nine to five"],
    ["9 - 5", "nine to five"],
    ["10-20 minutes", "ten to twenty minutes"],
  ])("speaks decimal or range %s", (input, expected) => {
    expect(speakable(input)).toBe(expected);
  });

  it.each([
    ["unit 4B", "unit four B"],
    ["12C", "twelve C"],
    ["B4", "B four"],
    ["apt 7c", "apt seven c"],
  ])("separates letter-digit label %s", (input, expected) => {
    expect(speakable(input)).toBe(expected);
  });

  it.each([
    ["0", "zero"],
    ["80", "eighty"],
    ["105", "one hundred five"],
    ["2026", "two thousand twenty six"],
    ["1,200", "one thousand two hundred"],
    ["1,000,000", "one million"],
    [
      "999,999,999",
      "nine hundred ninety nine million nine hundred ninety nine thousand nine hundred ninety nine",
    ],
    ["1,234,567,890", "one two three four five six seven eight nine zero"],
  ])("speaks integer %s", (input, expected) => {
    expect(speakable(input)).toBe(expected);
  });

  it("leaves everything around the numbers byte for byte", () => {
    expect(speakable("It's 80 degrees, right?")).toBe("It's eighty degrees, right?");
    expect(speakable("No digits \u2014 just “quotes”.")).toBe("No digits \u2014 just “quotes”.");
  });

  it("leaves no ASCII digit in any sample", () => {
    for (const sample of SAMPLES) expect(speakable(sample)).not.toMatch(/[0-9]/);
  });
});

describe("SpeechNormalizer", () => {
  it("emits text before a number at once and holds the number until it ends", () => {
    const normalizer = new SpeechNormalizer();
    expect(normalizer.push("Call 843-")).toBe("Call ");
    expect(normalizer.push("555-0104")).toBe("");
    expect(normalizer.push(" now")).toBe(
      "eight four three, five five five, zero one zero four now",
    );
    expect(normalizer.flush()).toBe("");
  });

  it("holds a trailing $, + or (", () => {
    const normalizer = new SpeechNormalizer();
    expect(normalizer.push("only $")).toBe("only ");
    expect(normalizer.push("5 (")).toBe("");
    expect(normalizer.push("cash)")).toBe("five dollars (cash)");
  });

  it("keeps label spacing and ordinals across deltas", () => {
    expect(stream(["unit ", "4", "B"])).toBe("unit four B");
    expect(stream(["B", "4"])).toBe("B four");
    expect(stream(["the 2", "1", "s", "t floor"])).toBe("the twenty first floor");
  });

  it("matches speakable for every single split point", () => {
    for (const sample of SAMPLES) {
      const expected = speakable(sample);
      for (let i = 0; i <= sample.length; i += 1) {
        expect(stream([sample.slice(0, i), sample.slice(i)])).toBe(expected);
      }
    }
  });

  it("matches speakable for random multi-splits", () => {
    const next = random(42);
    for (const sample of SAMPLES) {
      const expected = speakable(sample);
      for (let round = 0; round < 50; round += 1) {
        const parts: string[] = [];
        let start = 0;
        while (start < sample.length) {
          const size = Math.floor(next() * 6);
          parts.push(sample.slice(start, start + size));
          start += size;
        }
        expect(stream(parts)).toBe(expected);
      }
    }
  });

  it("matches speakable one character at a time", () => {
    for (const sample of SAMPLES) expect(stream([...sample])).toBe(speakable(sample));
  });
});

describe("the emergency number", () => {
  it.each([
    ["911", "nine one one"],
    ["9-1-1", "nine one one"],
    ["9 1 1", "nine one one"],
    ["911 is the number to call.", "nine one one is the number to call."],
    ["9-1-1 is the number to call.", "nine one one is the number to call."],
    ["Leave and call 911", "Leave and call nine one one"],
    ["Leave and call 9 1 1.", "Leave and call nine one one."],
    ["Call 911, then wait outside.", "Call nine one one, then wait outside."],
    ["Call 9-1-1! Now.", "Call nine one one! Now."],
    ["Did you call 911?", "Did you call nine one one?"],
    ["(call 911)", "(call nine one one)"],
    [FIRE_SAFETY_NOTICE, "If you see flames or smoke, leave and call nine one one."],
  ])("speaks %s as nine one one", (input, expected) => {
    expect(speakable(input)).toBe(expected);
  });

  it.each([
    ["19110", "nineteen thousand one hundred ten"],
    ["1911", "one thousand nine hundred eleven"],
    ["9119", "nine thousand one hundred nineteen"],
    ["911,000", "nine hundred eleven thousand"],
    ["$911", "nine hundred eleven dollars"],
    ["$911.50", "nine hundred eleven dollars and fifty cents"],
    ["911-555-0104", "nine one one, five five five, zero one zero four"],
    ["(843) 911-0104", "eight four three, nine one one, zero one zero four"],
    ["843-555-9110", "eight four three, five five five, nine one one zero"],
    ["911.5", "nine hundred eleven point five"],
    ["9.11", "nine point one one"],
    ["911th", "nine hundred eleventh"],
    ["the 911th caller", "the nine hundred eleventh caller"],
    ["9-11", "nine to eleven"],
  ])("does not read %s as the emergency number", (input, expected) => {
    expect(speakable(input)).toBe(expected);
  });

  it.each(["call 911.", "call 9-1-1.", "call 9 1 1.", "911 now.", FIRE_SAFETY_NOTICE])(
    "streams %s split at every point and into single characters",
    (text) => {
      const expected = speakable(text);
      expect(expected).toContain("nine one one");
      for (let i = 0; i <= text.length; i += 1)
        expect(stream([text.slice(0, i), text.slice(i)])).toBe(expected);
      for (let i = 0; i <= text.length; i += 1)
        for (let j = i; j <= text.length; j += 1)
          expect(stream([text.slice(0, i), text.slice(i, j), text.slice(j)])).toBe(expected);
      expect(stream([...text])).toBe(expected);
    },
  );

  it("holds a trailing digit until the emergency number is complete", () => {
    const normalizer = new SpeechNormalizer();
    expect(normalizer.push("call 9")).toBe("call ");
    expect(normalizer.push("11.")).toBe("");
    expect(normalizer.push(" Then")).toBe("nine one one. Then");
    expect(normalizer.flush()).toBe("");
    expect(stream(["call 9", "11."])).toBe("call nine one one.");
  });

  it("keeps a price and a decimal split across pieces", () => {
    expect(stream(["$9", "11"])).toBe("nine hundred eleven dollars");
    expect(stream(["911", ".5"])).toBe("nine hundred eleven point five");
    expect(stream(["911", "th"])).toBe("nine hundred eleventh");
  });
});

describe("writtenSpeech", () => {
  const custom = "If there is any smoke, get out now and call 9-1-1.";

  it("restores the written form of a server sentence in an echoed transcript", () => {
    expect(
      writtenSpeech(
        "I'm treating this as an emergency. If you see flames or smoke, leave and call nine one one. What number should we use?",
        [FIRE_SAFETY_NOTICE],
      ),
    ).toBe(`I'm treating this as an emergency. ${FIRE_SAFETY_NOTICE} What number should we use?`);
    expect(writtenSpeech(speakable(custom), [FIRE_SAFETY_NOTICE, custom])).toBe(custom);
  });

  it("leaves any other nine one one as spoken", () => {
    expect(writtenSpeech("Leave the area and call nine one one now.", [FIRE_SAFETY_NOTICE])).toBe(
      "Leave the area and call nine one one now.",
    );
    expect(writtenSpeech("Call nine one one.", ["Call the office."])).toBe("Call nine one one.");
  });
});

describe("withoutServerAcknowledgements", () => {
  it("strips the server's own phrases and keeps the model's words", () => {
    expect(
      withoutServerAcknowledgements("One moment. Still working on that. Rent is due on the first."),
    ).toBe("Rent is due on the first.");
    expect(withoutServerAcknowledgements("Okay. Rent is due on the first.")).toBe(
      "Okay. Rent is due on the first.",
    );
  });
});

describe("answersCaller", () => {
  it.each([
    "Let me check on that.",
    "One moment.",
    "Let me look that up for you.",
    "Sure, one moment. Let me look that up for you.",
    "Okay, let me see what we have.",
    "Just a moment longer. I'll check on that for you.",
    "Still working on that. One sec, I'm checking now.",
    "Bear with me while I pull that up.",
    "Great question!",
    "",
    "One moment while I check that for you.",
    "Let me check on that for you and see what we have.",
    "Is there anything else I can help you with today?",
    "Sure, one moment. Is there anything else I can help you with today?",
    "Let me tell you, it is $1,850.",
    "A two bedroom is $1850. Let me look for others.",
    "We have nothing like that, sorry.",
    "Which one would you like to hear about?",
  ])("does not count %j as an answer", (text) => {
    expect(answersCaller(text)).toBe(false);
  });

  it.each([
    "A two bedroom is $1850 a month.",
    "One moment. A two bedroom is eighteen fifty a month.",
    "Still working on that. We have no two bedrooms right now.",
    "It is eighteen fifty.",
    "We have nothing available right now.",
    "A two bedroom, two bath is eighteen fifty a month. Fees apply on top, including a monthly one. Would you like me to go through them?",
    "Yes, we have one two bedroom, two bath available April first, at eighteen fifty a month. The office must confirm any fees. Would you like me to take your details for follow-up?",
    "I don't see any current two bedroom listings that I can quote right now. Would you like me to take a message so the office can follow up with you?",
    "Yes, we have a two bedroom, two bath available April first for eighteen hundred fifty dollars a month. The office must confirm any fees on top of that.",
    "Yes, we have a two bedroom, two bath, about 950 square feet, at $1,850 a month, available April 1st. The office must confirm any fees. Would you like me to take your details for follow-up?",
  ])("counts %j as an answer", (text) => {
    expect(answersCaller(text)).toBe(true);
  });

  it(`needs ${ANSWER_MIN_WORDS} words after the hold phrases`, () => {
    expect(ANSWER_MIN_WORDS).toBe(4);
    expect(answersCaller("One moment. Rent is eighteen.")).toBe(false);
    expect(answersCaller("One moment. Rent is eighteen fifty.")).toBe(true);
  });
});
