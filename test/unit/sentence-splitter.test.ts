import { describe, expect, it } from "vitest";
import { SentenceSplitter } from "../../src/twilio/relay/sentence-splitter.js";

function split(text: string, size = text.length): string[] {
  const s = new SentenceSplitter();
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(...s.push(text.slice(i, i + size)));
  const rest = s.flush();
  if (rest !== null) out.push(rest);
  return out;
}

describe("SentenceSplitter", () => {
  it("cuts at a comma only once the piece, counting its trailing space, passes 120 characters", () => {
    expect(split(`${"a".repeat(118)}, rest`)).toEqual([`${"a".repeat(118)}, rest`]);
    expect(split(`${"a".repeat(119)}, rest`)).toEqual([`${"a".repeat(119)}, `, "rest"]);
  });

  it("emits nothing for an empty delta and null on an empty flush", () => {
    const s = new SentenceSplitter();
    expect(s.push("")).toEqual([]);
    expect(s.flush()).toBeNull();
  });

  it("holds a sentence until the terminator is followed by whitespace", () => {
    const s = new SentenceSplitter();
    expect(s.push("Hello there.")).toEqual([]);
    expect(s.push(" Next")).toEqual(["Hello there. "]);
    expect(s.flush()).toBe("Next");
  });

  it("splits on . ! ? and newlines", () => {
    expect(split("One. Two! Three? Four\nFive")).toEqual([
      "One. ",
      "Two! ",
      "Three? ",
      "Four\n",
      "Five",
    ]);
  });

  it("does not split inside numbers", () => {
    expect(split("It costs 4.5 dollars. Ok")).toEqual(["It costs 4.5 dollars. ", "Ok"]);
  });

  it("does not split after common abbreviations", () => {
    const text = "Mr. Smith in Apt. 4 at 12 St. Louis Ave. called Dr. Lee about unit No. 7. Done";
    expect(split(text)).toEqual([
      "Mr. Smith in Apt. 4 at 12 St. Louis Ave. ",
      "called Dr. Lee about unit No. 7. ",
      "Done",
    ]);
  });

  it("still splits when a lowercase word happens to end like an abbreviation", () => {
    expect(split("I said no. Then I left.")).toEqual(["I said no. ", "Then I left."]);
  });

  it("emits at a comma or semicolon only once the piece is long", () => {
    const short = "Short clause, and more.";
    expect(split(short)).toEqual([short]);
    const long = `${"a".repeat(130)}, then this; and that, end.`;
    expect(split(long)).toEqual([`${"a".repeat(130)}, `, "then this; and that, end."]);
    const twoLong = `${"b".repeat(125)}; ${"c".repeat(125)}, tail`;
    expect(split(twoLong)).toEqual([`${"b".repeat(125)}; `, `${"c".repeat(125)}, `, "tail"]);
  });

  it("never emits a whitespace-only piece", () => {
    expect(split("\n\n Hello.\n\n")).toEqual(["\n\n Hello.\n", "\n"]);
  });

  it("is independent of how the input is chunked", () => {
    const text =
      "Thanks for calling. The water heater is covered by the landlord, see section 4.2 of the lease! " +
      "Mr. Jones will call you back tomorrow?\nAnything else";
    const whole = split(text);
    for (const size of [1, 2, 3, 5, 7, 11]) expect(split(text, size)).toEqual(whole);
  });

  it("preserves the input exactly", () => {
    const text = "  Leading space. Trailing   spaces!   Tabs\tand\r\nreturns. 4.5 No. 3 end";
    for (const size of [1, 4, 64]) expect(split(text, size).join("")).toBe(text);
  });
});
