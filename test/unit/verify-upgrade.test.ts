import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GAPS } from "../../verify/gaps.js";
import { coverage } from "../../verify/lib/coverage.js";
import { fixtureProblems } from "../../verify/lib/fixtures.js";
import { FIXTURE_DIR } from "../../verify/lib/run.js";
import { prepareUpgradeImage, UPGRADE_BASELINE, UPGRADE_IMAGE } from "../../verify/lib/upgrade.js";
import { RELEASE_SCENARIOS, SCENARIOS } from "../../verify/scenarios/index.js";

describe("upgrade baseline", () => {
  const releaseCapabilities = RELEASE_SCENARIOS.flatMap((scenario) => scenario.proves);

  it("pins a full commit SHA or nothing", () => {
    if (UPGRADE_BASELINE === null) expect(UPGRADE_IMAGE).toBeNull();
    else {
      expect(UPGRADE_BASELINE).toMatch(/^[0-9a-f]{40}$/);
      expect(UPGRADE_IMAGE).toBe(`tangerine:verify-upgrade-${UPGRADE_BASELINE}`);
    }
  });

  it("registers the release scenarios only when a baseline is pinned, and declares their gaps otherwise", () => {
    expect(releaseCapabilities.sort()).toEqual([
      "lifecycle.rollback.previous_release",
      "lifecycle.upgrade.from_release",
    ]);
    for (const scenario of RELEASE_SCENARIOS) {
      expect(scenario.useUpgradeBaseline).toBe(true);
      expect(SCENARIOS.includes(scenario)).toBe(UPGRADE_BASELINE !== null);
    }
    expect([...GAPS].sort()).toEqual(UPGRADE_BASELINE === null ? releaseCapabilities : []);
    expect(coverage(SCENARIOS).problems).toEqual([]);
  });

  it("keeps the release scenario fixtures accounted for either way", () => {
    const names = [...new Set([...SCENARIOS, ...RELEASE_SCENARIOS])]
      .filter((scenario) => !("runStandalone" in scenario))
      .map((scenario) => scenario.name);
    expect(fixtureProblems(FIXTURE_DIR, names)).toEqual([]);
  });

  it.skipIf(UPGRADE_BASELINE !== null)(
    "prepares nothing without a pinned baseline, even outside a Git repository",
    async () => {
      const empty = mkdtempSync(join(tmpdir(), "verify-upgrade-no-git-"));
      try {
        await expect(prepareUpgradeImage(empty)).resolves.toBeNull();
      } finally {
        rmSync(empty, { recursive: true, force: true });
      }
    },
  );
});
