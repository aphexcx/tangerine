import { describe, expect, it } from "vitest";
import {
  applyNoise,
  NOISE_KINDS,
  NOISE_PROFILES,
  type NoiseKind,
  type NoiseRates,
} from "../../sim/noise.js";
import { createRng } from "../../sim/rng.js";

const SAMPLE =
  "Hi, my unit is 4B. There is a slow drip under the kitchen sink and it smells like gas for a week.";

const INPUTS = [
  SAMPLE,
  "My toilet is overflowing and the water heater is leaking.",
  "Call me back at 843-555-0187. I'm in unit 12.",
  "The smoke detector keeps beeping. It's been two days.",
  "my unit is four b",
];

const SHORT_INPUTS = ["ok", "yes", "no.", "4B", "Um.", "hi there", "?"];

const ALL_ON: NoiseRates = Object.fromEntries(NOISE_KINDS.map((kind) => [kind, 1]));

const UNIT_4B_FORMS = ["4 B", "four b", "four bee", "four be", "for b", "for bee", "for be"];

describe("applyNoise", () => {
  it("is deterministic for the same seed and input", () => {
    const run = (seed: string) => {
      const rng = createRng(seed);
      return INPUTS.map((text) => applyNoise(text, NOISE_PROFILES.heavy, rng));
    };
    expect(run("seed-1")).toEqual(run("seed-1"));
  });

  it("produces different output for different seeds across a batch", () => {
    const texts = (seed: string) => {
      const rng = createRng(seed);
      return INPUTS.map((text) => applyNoise(text, NOISE_PROFILES.heavy, rng).text);
    };
    expect(texts("seed-a")).not.toEqual(texts("seed-b"));
  });

  it("leaves text untouched and applies nothing under the clean profile", () => {
    for (const text of INPUTS) {
      expect(applyNoise(text, NOISE_PROFILES.clean, createRng("clean"))).toEqual({
        text,
        applied: [],
      });
    }
  });

  it.each(NOISE_KINDS)("changes the text and records %s when its rate is 1", (kind: NoiseKind) => {
    for (let seed = 0; seed < 20; seed++) {
      const result = applyNoise(SAMPLE, { [kind]: 1 }, createRng(String(seed + kind)));
      expect(result.text).not.toBe(SAMPLE);
      expect(result.applied).toEqual([kind]);
    }
  });

  it("applies scenario garbles whenever garble is enabled and the phrase occurs", () => {
    const garbles = [["slow drip", "slide direct"]] as const;
    const result = applyNoise(
      "There's a slow drip in the bathroom.",
      { garble: 0.01 },
      createRng("g"),
      {
        garbles,
      },
    );
    expect(result.text).toBe("There's a slide direct in the bathroom.");
    expect(result.applied).toEqual(["garble"]);
    expect(applyNoise("Slow drip.", { garble: 0.01 }, createRng("g"), { garbles }).text).toBe(
      "Slide direct.",
    );
  });

  it("rewrites the caller's unit as a wrong-then-right self-correction", () => {
    const unit = { label: "4B", wrong: "4A" };
    for (const text of ["My unit is 4B and the sink leaks.", "my unit is four b", "I'm in 4-b."]) {
      const result = applyNoise(text, { self_correction: 1 }, createRng(text), { unit });
      expect(result.text).toContain("four a, sorry, four b");
      expect(result.applied).toEqual(["self_correction"]);
    }
  });

  it("falls back to a false start when no unit occurs", () => {
    const result = applyNoise(
      "The kitchen sink is clogged",
      { self_correction: 1 },
      createRng("fs"),
    );
    expect(result.text).not.toBe("The kitchen sink is clogged");
    expect(result.text.split(" ").length).toBeGreaterThan(5);
  });

  it("rewrites a unit label into another spoken or written form", () => {
    const seen = new Set<string>();
    for (let seed = 0; seed < 50; seed++) {
      const { text } = applyNoise("I'm in 4B", { number_variant: 1 }, createRng(String(seed)));
      const form = text.replace(/^I'm in /, "");
      expect(UNIT_4B_FORMS).toContain(form);
      seen.add(form);
    }
    expect(seen.size).toBeGreaterThan(3);
  });

  it("flips plain numbers and phone numbers between digits and words", () => {
    const rng = createRng("numbers");
    expect(applyNoise("I'm in unit 12", { number_variant: 1 }, rng).text).toBe(
      "I'm in unit twelve",
    );
    expect(applyNoise("there are two leaks", { number_variant: 1 }, rng).text).toBe(
      "there are 2 leaks",
    );
    for (let seed = 0; seed < 20; seed++) {
      const spoken = applyNoise(
        "Call 843-555-0187",
        { number_variant: 1 },
        createRng(String(seed)),
      );
      expect(spoken.text).toMatch(
        /^Call (?:(?:zero|one|two|three|four|five|six|seven|eight|nine) ?){9,10}$/,
      );
      const written = applyNoise(
        "call eight four three five five five zero one eight seven",
        { number_variant: 1 },
        createRng(String(seed)),
      );
      expect(written.text).toMatch(/^call (?:843-555-0187|\d{9})$/);
    }
  });

  it("cuts long utterances short and skips short ones", () => {
    const words = SAMPLE.split(" ").length;
    for (let seed = 0; seed < 20; seed++) {
      const { text } = applyNoise(SAMPLE, { cutoff: 1 }, createRng(String(seed)));
      const kept = text.split(" ").length;
      expect(kept).toBeGreaterThanOrEqual(Math.max(3, Math.floor(words * 0.5)));
      expect(kept).toBeLessThan(words);
      expect(text).not.toMatch(/[.,!?]$/);
    }
    expect(applyNoise("the sink leaks badly", { cutoff: 1 }, createRng("c")).applied).toEqual([]);
  });

  it("joins sentences and appends the second issue in a run-on", () => {
    const result = applyNoise("The sink leaks. It's bad.", { run_on: 1 }, createRng("r"), {
      runOnClause: "the closet door is off its track",
    });
    expect(result.text).toMatch(
      /^The sink leaks(?: and| so|, and) it's bad and also the closet door is off its track\.$/,
    );
  });

  it("never returns empty text for short inputs", () => {
    for (let seed = 0; seed < 200; seed++) {
      for (const text of SHORT_INPUTS) {
        for (const rates of [ALL_ON, NOISE_PROFILES.heavy]) {
          expect(applyNoise(text, rates, createRng(String(seed))).text.trim()).not.toBe("");
        }
      }
    }
  });

  it("never lists a kind twice and only lists known kinds", () => {
    for (let seed = 0; seed < 200; seed++) {
      const rng = createRng(String(seed));
      for (const text of INPUTS) {
        const { applied } = applyNoise(text, seed % 2 ? ALL_ON : NOISE_PROFILES.heavy, rng, {
          unit: { label: "4B", wrong: "4A" },
          runOnClause: "the closet door is off its track",
        });
        expect(new Set(applied).size).toBe(applied.length);
        for (const kind of applied) expect(NOISE_KINDS).toContain(kind);
      }
    }
  });
});

describe("noise rates and order", () => {
  it("treats a missing kind as rate 0 and attempts each listed kind once per utterance", () => {
    for (let seed = 0; seed < 50; seed++) {
      const only = applyNoise(SAMPLE, { filler: 1 }, createRng(String(seed)));
      expect(only.applied).toEqual(["filler"]);
      let draws = 0;
      const base = createRng(String(seed));
      const counting = {
        ...base,
        chance: (p: number) => {
          draws++;
          return base.chance(p);
        },
      };
      applyNoise(SAMPLE, { filler: 0.5, cutoff: 0.5 }, counting);
      expect(draws).toBe(2);
    }
  });

  it("applies scenario garbles only when garble is enabled, on top of the built-in list", () => {
    const garbles = [["closet door", "closed or"]] as const;
    const text = "The closet door and the water heater are broken.";
    expect(applyNoise(text, {}, createRng("g"), { garbles })).toEqual({ text, applied: [] });
    expect(applyNoise(text, { filler: 0 }, createRng("g"), { garbles }).text).toBe(text);
    expect(applyNoise(text, { garble: 1 }, createRng("g"), { garbles }).text).toBe(
      "The closed or and the water hitter are broken.",
    );
    expect(applyNoise("CLOSET DOOR.", { garble: 0.01 }, createRng("g"), { garbles }).text).toBe(
      "CLOSED OR.",
    );
  });

  it("runs the transforms in one fixed order whatever order the rates list them in", () => {
    const reversed = Object.fromEntries([...NOISE_KINDS].reverse().map((kind) => [kind, 1]));
    for (let seed = 0; seed < 50; seed++) {
      const forward = applyNoise(SAMPLE, ALL_ON, createRng(String(seed)));
      const backward = applyNoise(SAMPLE, reversed, createRng(String(seed)));
      expect(backward).toEqual(forward);
    }
    expect(applyNoise(SAMPLE, ALL_ON, createRng("0")).applied[0]).toBe("garble");
  });
});
