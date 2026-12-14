import { requireWorkerDatabase, runId } from "./test-database.js";

const poolId = process.env.VITEST_POOL_ID ?? "1";
const run = runId();
const marker = `${run}:${poolId}`;
if (process.env.TANGERINE_TEST_DATABASE_WORKER !== marker) {
  const path = await requireWorkerDatabase(poolId, run);
  process.env.TANGERINE_DB_PATH_TEST = path;
  process.env.TANGERINE_DB_PATH = path;
  process.env.TANGERINE_TEST_DATABASE_WORKER = marker;
}
