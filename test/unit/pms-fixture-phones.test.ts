import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const FIXTURES = fileURLToPath(new URL("../fixtures", import.meta.url));

const PHONE_LIKE = /(?<!\d)(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?!\d)/g;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

/** The reserved fictional range: any area code, exchange 555, line 0100 to 0199. */
function fictional(match: string): boolean {
  const digits = match.replace(/\D/g, "");
  const national = digits.length === 11 ? digits.slice(1) : digits;
  return national.slice(3, 6) === "555" && national.slice(6, 8) === "01";
}

function realLooking(text: string): string[] {
  return [...text.matchAll(PHONE_LIKE)].map((m) => m[0]).filter((m) => !fictional(m));
}

describe("fixture phone numbers", () => {
  it("recognizes phone shapes and the reserved range", () => {
    const otherExchange = ["+1", "000", "554", "0100"].join("");
    const outsideRange = ["000", "555", "0200"].join("-");
    expect(realLooking(`${otherExchange} (843) 555-0113 843.555.0114 x12 +18435550199`)).toEqual([
      otherExchange,
    ]);
    expect(realLooking(`"2026-04-23 15:30:58", "105781", 39.7817, "${outsideRange}"`)).toEqual([
      outsideRange,
    ]);
  });

  it("every phone under test/fixtures is a 555-01XX number", () => {
    const offenders = files(FIXTURES).flatMap((path) =>
      realLooking(readFileSync(path, "utf8")).map((m) => `${path}: ${m}`),
    );
    expect(files(FIXTURES).length).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});
