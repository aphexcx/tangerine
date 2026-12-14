import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { docker, dockerOk } from "../lib/docker.js";
import type { Scenario } from "../lib/scenario.js";

export const lifecycleRestoreDrill: Scenario = {
  name: "lifecycle-restore-drill",
  summary:
    "The shipped restore drill refuses an unconfigured invocation or a missing replica and checks a real local Litestream replica.",
  proves: ["lifecycle.restore_drill"],
  line: { kind: "legacy" },
  world: ["openWorkOrder"],
  async run({ cell, observe }) {
    const scratch = join(cell.dataDir, "restore-drill");
    mkdirSync(scratch);
    chmodSync(scratch, 0o777);
    for (const replica of ["populated", "missing"]) {
      const config = join(scratch, `${replica}.yml`);
      writeFileSync(
        config,
        `dbs:\n  - path: /data/tangerine.db\n    replicas:\n      - type: file\n        path: /replicas/${replica}\n`,
      );
      chmodSync(config, 0o644);
    }
    const container = [
      "run",
      "--pull=never",
      "--rm",
      "--network",
      "none",
      "--label",
      `verify-run=${cell.harness.runId}`,
    ];
    const drill = (replica?: "populated" | "missing") =>
      docker([
        ...container,
        "-v",
        `${cell.dataDir}:/data:ro`,
        "-v",
        `${scratch}:/replicas:ro`,
        ...(replica ? ["-e", `LITESTREAM_CONFIG=/replicas/${replica}.yml`] : []),
        "--entrypoint",
        "node",
        cell.harness.image,
        "dist/db/restore-drill.js",
      ]);
    const unconfigured = await drill();
    assert.equal(unconfigured.code, 1);
    assert.match(unconfigured.stderr, /replication is not configured/);

    await dockerOk([
      ...container,
      "-v",
      `${cell.dataDir}:/data`,
      "-v",
      `${scratch}:/replicas`,
      "--entrypoint",
      "litestream",
      cell.harness.image,
      "replicate",
      "-once",
      "-force-snapshot",
      "-config",
      "/replicas/populated.yml",
    ]);

    const restored = await drill("populated");
    assert.equal(restored.code, 0, restored.stderr);
    const report = restored.stdout.trim().split("\n");
    assert.deepEqual(report, [
      "integrity_check: ok",
      "foreign_key_check: clean",
      "fts triggers: present",
      "properties: live 1, restored 1",
      "residents: live 2, restored 2",
      "resident_phones: live 2, restored 2",
      "calls: live 0, restored 0",
      "call_turns: live 0, restored 0",
      "document_chunks: live 2, restored 2",
      "work_orders: live 1, restored 1",
      "restore drill passed: /data/tangerine.db is recoverable from /replicas/populated.yml",
    ]);

    const missing = await drill("missing");
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /restore drill failed: litestream restore exited 1:/);
    observe("restore", { unconfiguredExit: unconfigured.code, missingExit: missing.code, report });
  },
};
