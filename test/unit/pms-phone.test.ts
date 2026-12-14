import { describe, expect, it } from "vitest";
import { normalizePhone } from "../../src/integrations/pms/phone.js";

describe("normalizePhone", () => {
  it.each([
    ["(843) 555-0111", "+18435550111"],
    ["1-843-555-0112", "+18435550112"],
    ["843.555.0113 ext. 12", "+18435550113"],
    ["843-555-0114 x9", "+18435550114"],
    ["+44 20 7946 0958", "+442079460958"],
  ])("reads %j as %s", (raw, e164) => {
    expect(normalizePhone(raw)).toBe(e164);
  });

  it.each([
    "",
    "555-0111",
    "143-555-0111",
    "843-155-0111",
    "843-555-01111",
    "call 843-555-0111",
    "843-555-0111 or 843-555-0112",
    "44 20 7946 0958",
    "+44 20",
  ])("returns null for %j rather than guess", (raw) => {
    expect(normalizePhone(raw)).toBeNull();
  });
});
