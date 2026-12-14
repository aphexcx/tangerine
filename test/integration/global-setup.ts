import {
  dropRunDatabases,
  pruneAbandonedWorkerDatabases,
  requireTemplateDatabase,
  runIdFor,
} from "./test-database.js";

export default async function setup() {
  const run = runIdFor(process.pid);
  process.env.TANGERINE_TEST_RUN_ID = run;
  await requireTemplateDatabase();
  await pruneAbandonedWorkerDatabases(run).catch(() => undefined);
  return async () => {
    await dropRunDatabases(run).catch(() => undefined);
  };
}
