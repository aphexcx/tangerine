import { describe, expect, it } from "vitest";
import {
  answersCaller,
  describesFireRisk,
  withoutServerAcknowledgements,
} from "../../src/agent/speech.js";
import { statedListingSearch } from "../../src/listings/stated-search.js";
import { callerAddedWords } from "../../src/retell/session.js";

const LENGTH = 20_000;
const fill = (unit: string) => unit.repeat(Math.ceil(LENGTH / unit.length)).slice(0, LENGTH);
const RUNS = [" ", "\t", "1", ",", ".", "-", "not ", "ok ", "2 or ", ",.", "1,", "one "];
const PREFIXES = [
  "",
  "under",
  "under 100",
  "under 1850",
  "under $1,850",
  "budget is 1850",
  "no more than 2",
  "two",
  "two bedroom",
  "2 bed",
  "2",
  "at least",
  "Let me check",
  "One moment",
  "Sure, one moment.",
  "okay",
  "spark",
  "heat",
  "fuse",
  "hot stove",
];
const caller = (content: string) => [{ role: "user" as const, content }];
const callerGrew = (text: string) => callerAddedWords(caller(text), caller(`${text} wait wait`));
const HELPERS: [string, (text: string) => unknown][] = [
  ["statedListingSearch", statedListingSearch],
  ["answersCaller", answersCaller],
  ["withoutServerAcknowledgements", withoutServerAcknowledgements],
  ["callerAddedWords", callerGrew],
  ["describesFireRisk", describesFireRisk],
];
const uniqueWords = Array.from({ length: LENGTH }, (_, index) => `w${index.toString(36)}`).join(
  " ",
);
const CASES: [string, string, (text: string) => unknown][] = [
  ...HELPERS.flatMap(([name, helper]) =>
    PREFIXES.flatMap((prefix) =>
      RUNS.flatMap((run): [string, string, (text: string) => unknown][] => [
        [name, `${prefix}${fill(run)}`, helper],
        [name, `${prefix} ${fill(run)}x`, helper],
      ]),
    ),
  ),
  ["callerAddedWords", uniqueWords, callerGrew],
  ["statedListingSearch", `${"1".repeat(LENGTH)} bedroom`, statedListingSearch],
  ["statedListingSearch", `${"1".repeat(LENGTH)} sqft`, statedListingSearch],
  ["statedListingSearch", `${"1,".repeat(LENGTH / 2)} sqft`, statedListingSearch],
  ["statedListingSearch", fill("under "), statedListingSearch],
  ["describesFireRisk", fill("sparkx"), describesFireRisk],
  ["describesFireRisk", `${fill("hot ")}x`, describesFireRisk],
  ["describesFireRisk", `${fill("heat ")}x`, describesFireRisk],
  ["describesFireRisk", `${fill("fuse ")}x`, describesFireRisk],
  ["describesFireRisk", `${fill("a")} hot`, describesFireRisk],
];

describe("hostile caller and model text", () => {
  it.each(
    CASES.map(([name, text, helper]) => ({
      name,
      text,
      helper,
      label: `${JSON.stringify(text.slice(0, 24))}, ${text.length} characters,`,
    })),
  )("$name finishes $label within 50 ms", ({ text, helper }) => {
    expect(text.length).toBeGreaterThanOrEqual(LENGTH);
    const startedAt = performance.now();
    helper(text);
    expect(performance.now() - startedAt).toBeLessThan(50);
  });
});
