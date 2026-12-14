import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  pruneAbandonedWorkerDatabases,
  runIdFor,
  workerDatabasePath,
} from "../integration/test-database.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "worker-prune-"));
  vi.stubEnv("TANGERINE_TEST_DB_DIR", directory);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function workerFiles(pid: number, poolId: string): string[] {
  const path = workerDatabasePath(poolId, runIdFor(pid));
  const files = [path, `${path}-wal`, `${path}-shm`];
  for (const file of files) writeFileSync(file, "");
  return files.map((file) => basename(file));
}

it("prunes every file of a dead run and keeps every file of a live one, whatever the pool id", async () => {
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  if (dead === undefined) throw new Error("no child pid");
  workerFiles(dead, "1");
  workerFiles(dead, "12");
  const live = [...workerFiles(process.pid, "3"), ...workerFiles(process.pid, "45")];
  await pruneAbandonedWorkerDatabases(runIdFor(0));
  expect(readdirSync(directory).sort()).toEqual(live.sort());
});
