import { describe, expect, it } from "vitest";
import { createRng } from "../../sim/rng.js";

const draw = (seed: string, count: number) => {
  const rng = createRng(seed);
  return Array.from({ length: count }, () => rng.next());
};

describe("seeded rng", () => {
  it("yields the same sequence for the same seed string and another for a different one", () => {
    expect(draw("tangerine", 100)).toEqual(draw("tangerine", 100));
    expect(draw("tangerine", 100)).not.toEqual(draw("tangerine2", 100));
  });

  it("draws uniformly from [0, 1)", () => {
    const values = draw("range", 20_000);
    expect(Math.min(...values)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...values)).toBeLessThan(1);
    const buckets = [0, 0, 0, 0];
    for (const value of values) {
      const index = Math.floor(value * 4);
      buckets[index] = (buckets[index] ?? 0) + 1;
    }
    for (const bucket of buckets) expect(bucket / values.length).toBeCloseTo(0.25, 1);
  });
});
