import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createDb } from "../../src/db/client.js";
import { MIGRATIONS_FOLDER, runMigrations } from "../../src/db/migrate.js";

export function testDatabaseDir(): string {
  return process.env.TANGERINE_TEST_DB_DIR ?? join(tmpdir(), "tangerine-test");
}

function migrationsDigest(): string {
  const hash = createHash("sha256");
  for (const file of readdirSync(MIGRATIONS_FOLDER).sort()) {
    if (!file.endsWith(".sql")) continue;
    hash.update(file).update(readFileSync(join(MIGRATIONS_FOLDER, file)));
  }
  const meta = join(MIGRATIONS_FOLDER, "meta");
  for (const file of readdirSync(meta).sort()) {
    if (!file.endsWith(".json")) continue;
    hash.update(file).update(readFileSync(join(meta, file)));
  }
  return hash.digest("hex").slice(0, 12);
}

export function templateDatabasePath(): string {
  return join(testDatabaseDir(), `template-${migrationsDigest()}.db`);
}

const HOST = createHash("sha256").update(hostname()).digest("hex").slice(0, 6);

export function runIdFor(pid: number): string {
  return `${HOST}-${pid}`;
}

export function runId(): string {
  return process.env.TANGERINE_TEST_RUN_ID ?? runIdFor(process.ppid);
}

export function workerDatabasePath(poolId: string, run = runId()): string {
  return join(testDatabaseDir(), `worker-${run}-${poolId}.db`);
}

export async function prepareTemplateDatabase(): Promise<void> {
  const template = templateDatabasePath();
  if (existsSync(template)) return;
  mkdirSync(testDatabaseDir(), { recursive: true });
  const building = `${template}.${process.pid}.tmp`;
  rmSync(building, { force: true });
  const { db, sqlite } = createDb(building);
  try {
    await runMigrations({ db, sqlite });
    sqlite.exec("pragma wal_checkpoint(truncate)");
  } finally {
    sqlite.close();
  }
  renameSync(building, template);
}

export async function prepareWorkerDatabase(poolId: string, run = runId()): Promise<string> {
  const path = workerDatabasePath(poolId, run);
  rmSync(path, { force: true });
  rmSync(`${path}-wal`, { force: true });
  rmSync(`${path}-shm`, { force: true });
  copyFileSync(templateDatabasePath(), path);
  return path;
}

export async function dropRunDatabases(run = runId()): Promise<void> {
  const prefix = `worker-${run}-`;
  for (const file of readdirSync(testDatabaseDir())) {
    if (!file.startsWith(prefix)) continue;
    rmSync(join(testDatabaseDir(), file), { force: true });
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function pruneAbandonedWorkerDatabases(run = runId()): Promise<void> {
  const prefix = `worker-${HOST}-`;
  const current = `worker-${run}-`;
  for (const file of readdirSync(testDatabaseDir())) {
    if (!file.startsWith(prefix) || file.startsWith(current)) continue;
    const owner = Number(basename(file).slice(prefix.length).split("-")[0]);
    if (isProcessAlive(owner)) continue;
    rmSync(join(testDatabaseDir(), file), { force: true });
  }
}

export async function requireTemplateDatabase(): Promise<void> {
  await prepareTemplateDatabase();
}

export async function requireWorkerDatabase(poolId: string, run = runId()): Promise<string> {
  return prepareWorkerDatabase(poolId, run);
}
