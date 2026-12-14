import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonical, digest } from "../verify/lib/digest.js";
import { SCENARIOS } from "../verify/scenarios/index.js";
import { plan, requireReports, validateReport } from "./ci-verify-shards.js";

const commit = "a".repeat(40);
const scenarioDigest = "b".repeat(64);
const imageId = `sha256:${scenarioDigest}`;
const reportFor = (names: string[]) => {
  const scenarios = names.map((name) => ({ name, ok: true, digest: scenarioDigest }));
  const roundDigest = digest(canonical(scenarios));
  return {
    commit,
    imageId,
    rounds: 2,
    deterministic: true,
    digest: roundDigest,
    roundDigests: [roundDigest, roundDigest],
    scenarios,
  };
};

test("each registered and newly added scenario is assigned once, in registry order within each shard", () => {
  const registry = [...SCENARIOS, { name: "new-scenario" }];
  const names = registry.map(({ name }) => name);
  const shards = plan(registry);
  assert.equal(shards.length, 4);
  assert.deepEqual(shards.flat().sort(), [...names].sort());
  for (const shard of shards)
    assert.deepEqual(
      shard,
      names.filter((name) => shard.includes(name)),
    );
  assert.deepEqual(plan(registry), shards);
  assert.throws(() => plan([...registry, { name: "new-scenario" }]), /Duplicate Verify scenario/);
});

test("requires passing reports for every planned shard", () => {
  const dir = mkdtempSync(join(tmpdir(), "verify-shard-reports-"));
  const shards = plan(SCENARIOS);
  try {
    const checksums = shards.map((names, index) => {
      const artifact = join(dir, `verify-shard-report-${index + 1}`);
      mkdirSync(artifact);
      const report = JSON.stringify(reportFor(names));
      writeFileSync(join(artifact, "verify-shard-report.json"), report);
      return digest(report);
    });
    requireReports(dir, shards, commit, imageId, checksums);
    assert.throws(() => requireReports(dir, shards, commit, imageId, []), /checksum mismatch/);
    const reportPath = join(dir, "verify-shard-report-4", "verify-shard-report.json");
    writeFileSync(reportPath, JSON.stringify(reportFor(shards[3] ?? []), null, 2));
    assert.throws(
      () => requireReports(dir, shards, commit, imageId, checksums),
      /checksum mismatch/,
    );
    rmSync(join(dir, "verify-shard-report-4"), { recursive: true });
    assert.throws(
      () => requireReports(dir, shards, commit, imageId, checksums),
      /verify-shard-report-4/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects incomplete, stale, and nondeterministic shard evidence", () => {
  const names = ["new-scenario"];
  const report = reportFor(names);
  validateReport(report, names, commit, imageId);
  for (const invalid of [
    { ...report, commit: "c".repeat(40) },
    { ...report, imageId: `sha256:${"c".repeat(64)}` },
    { ...report, rounds: 1 },
    { ...report, roundDigests: [report.digest] },
    { ...report, roundDigests: [report.digest, "c".repeat(64)] },
    { ...report, deterministic: false },
    { ...report, scenarios: [] },
    { ...report, scenarios: [...report.scenarios, ...report.scenarios] },
    { ...report, scenarios: [{ name: "new-scenario", ok: false, digest: scenarioDigest }] },
  ])
    assert.throws(() => validateReport(invalid, names, commit, imageId));
  assert.throws(
    () =>
      validateReport(
        { ...report, scenarios: [{ name: "new-scenario", ok: true, digest: "c".repeat(64) }] },
        names,
        commit,
        imageId,
      ),
    /scenario digests do not match/,
  );
});
