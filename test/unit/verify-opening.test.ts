import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OpeningSchedule } from "../../verify/fakes/opening.js";
import { coverage } from "../../verify/lib/coverage.js";
import { fixtureProblems } from "../../verify/lib/fixtures.js";
import { SCENARIOS } from "../../verify/scenarios/index.js";

type OpeningEntry = {
  key: string;
  request: { tools?: { name?: string }[]; messages?: { content?: unknown }[] };
};

const FIRST_CALL_OPENING =
  "Hi, my name is Ana Lee. I would like the office to follow up with me about renting a two bedroom at Maple Court.";

describe("opening schedules", () => {
  it("keeps a router-first hold blocked until Core acknowledges the router decision", async () => {
    const schedule = new OpeningSchedule("call", "caller", "router-first");
    const abort = new AbortController();
    let routerReleased = false;
    const router = schedule.ready("router", abort.signal).then(() => {
      routerReleased = true;
    });
    schedule.arrive("router");
    await Promise.resolve();
    expect(routerReleased).toBe(false);
    schedule.arrive("hold");
    await router;
    let holdReleased = false;
    const hold = schedule.ready("hold", abort.signal).then(() => {
      holdReleased = true;
    });
    await Promise.resolve();
    expect(holdReleased).toBe(false);
    schedule.decide("router", "none");
    await hold;
    expect(schedule.problem()).toBeNull();
  });

  it("never answers the losing hold when the router switches workflow", async () => {
    const schedule = new OpeningSchedule("call", "caller", "router-first");
    const abort = new AbortController();
    schedule.arrive("hold");
    schedule.arrive("router");
    schedule.decide("router", "workflow");
    const hold = schedule.ready("hold", abort.signal);
    abort.abort();
    expect(await hold).toBe(false);
  });

  it("keeps a stream-first router blocked until Core acknowledges the stream decision", async () => {
    const schedule = new OpeningSchedule("call", "caller", "stream-first");
    const abort = new AbortController();
    schedule.arrive("hold");
    let holdReleased = false;
    const hold = schedule.ready("hold", abort.signal).then(() => {
      holdReleased = true;
    });
    await Promise.resolve();
    expect(holdReleased).toBe(false);
    schedule.arrive("router");
    await hold;
    let routerReleased = false;
    const router = schedule.ready("router", abort.signal).then(() => {
      routerReleased = true;
    });
    await Promise.resolve();
    expect(routerReleased).toBe(false);
    schedule.decide("stream", null);
    await router;
    expect(schedule.problem()).toBeNull();
  });

  it("names a schedule mismatch instead of accepting a timeout as the chosen ordering", () => {
    const schedule = new OpeningSchedule("call_1", "caller", "stream-first");
    schedule.decide("router", "timeout");
    expect(schedule.problem()).toBe(
      "opening-order-mismatch: call_1 expected stream-first, observed router",
    );
  });

  it("rejects the historical missing call-1 hold fixture by scenario name", () => {
    const dir = mkdtempSync(join(tmpdir(), "verify-opening-"));
    try {
      const fixture = JSON.parse(
        readFileSync(
          new URL("../../verify/fixtures/voice-shared-number-leads.json", import.meta.url),
          "utf8",
        ),
      );
      const entries: OpeningEntry[] = fixture.entries;
      const routed = (entry: OpeningEntry) =>
        entry.request.tools?.some((tool) => tool.name === "route") ?? false;
      const router = entries.find(
        (entry) => routed(entry) && JSON.stringify(entry.request).includes(FIRST_CALL_OPENING),
      );
      const holds = entries.filter(
        (entry) => !routed(entry) && entry.request.messages?.at(-1)?.content === FIRST_CALL_OPENING,
      );
      expect(router).toBeDefined();
      expect(holds).toHaveLength(1);
      fixture.entries = entries.filter((entry) => !holds.includes(entry));
      writeFileSync(join(dir, "voice-shared-number-leads.json"), JSON.stringify(fixture));
      expect(fixtureProblems(dir, ["voice-shared-number-leads"])).toEqual([
        `missing-opening-fixture: voice-shared-number-leads.json router ${router?.key} lacks hold reply`,
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires deliberate coverage of both orders", () => {
    const scenarios = SCENARIOS.filter((s) => s.openingOrder !== "stream-first");
    expect(coverage(scenarios).problems).toContain(
      "missing-opening-order-coverage: no scenario exercises stream-first",
    );
    expect(coverage(SCENARIOS).problems).toEqual([]);
  });
});
