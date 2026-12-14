import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "@hono/zod-openapi";
import type { Config } from "../../config.js";
import { appliedMigrationCount, appliedSchemaVersion, migrationTags } from "../../db/migrate.js";
import { type DrillReport, litestreamSettings, restoreAndCheck } from "../../db/restore-drill.js";
import { ApiError, OperationNotAppliedError } from "../../http/errors.js";
import { defineOperation, type Operation } from "../types.js";

const NOT_CONFIGURED =
  "replication is not configured: set LITESTREAM_S3_BUCKET, or LITESTREAM_CONFIG for a replica that is not S3";
const SQLITE_SIDECARS = ["-wal", "-shm", "-journal"];

function restoreConfigPath(config: Config): string {
  const settings = litestreamSettings(config);
  if (!settings.configured) {
    throw new OperationNotAppliedError(422, "replication_not_configured", NOT_CONFIGURED);
  }
  return settings.configPath;
}

export class RestoreValidationError extends OperationNotAppliedError {
  constructor(readonly report: DrillReport) {
    super(500, "restore_validation_failed", "restored backup failed validation", report);
  }
}

function restoreFailure(outputPath: string, err: unknown): OperationNotAppliedError {
  if (err instanceof OperationNotAppliedError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new OperationNotAppliedError(
    500,
    "restore_failed",
    `restore into ${outputPath} failed: ${message}`,
  );
}

function errorCode(err: unknown): unknown {
  return err instanceof Error && "code" in err ? err.code : undefined;
}

function realPathOf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return join(realpathSync.native(dirname(path)), basename(path));
  }
}

function refuseLiveRestoreTarget(livePath: string, outputPath: string): void {
  const live = realPathOf(livePath);
  const target = realPathOf(outputPath);
  const targetStat = statSync(outputPath, { throwIfNoEntry: false });
  const livePaths = [live, ...SQLITE_SIDECARS.map((suffix) => `${live}${suffix}`)];
  for (const path of livePaths) {
    const sourceStat = targetStat && statSync(path, { throwIfNoEntry: false });
    if (
      target === path ||
      (sourceStat && targetStat.dev === sourceStat.dev && targetStat.ino === sourceStat.ino)
    ) {
      throw new OperationNotAppliedError(
        422,
        "validation_error",
        `refusing to restore over the live database ${livePath}; name another --output`,
      );
    }
  }
}

export function resolveRestoreTarget(livePath: string, requestedPath: string): string {
  if (livePath === ":memory:" || livePath.startsWith("file:")) {
    throw new OperationNotAppliedError(
      422,
      "validation_error",
      "backup restore requires a live database file path",
    );
  }
  const outputPath = resolve(requestedPath);
  const parent = dirname(outputPath);
  let realParent: string;
  try {
    realParent = realpathSync.native(parent);
    if (!statSync(realParent).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new OperationNotAppliedError(
      422,
      "validation_error",
      `no directory at ${parent} for --output`,
    );
  }
  refuseLiveRestoreTarget(livePath, outputPath);
  if (!statSync(livePath, { throwIfNoEntry: false })?.isFile()) {
    throw new OperationNotAppliedError(404, "not_found", `no database file at ${livePath}`);
  }
  if (SQLITE_SIDECARS.some((suffix) => outputPath.toLowerCase().endsWith(suffix))) {
    throw new OperationNotAppliedError(
      422,
      "validation_error",
      `refusing to use a SQLite sidecar path for --output: ${outputPath}`,
    );
  }
  const target = join(realParent, basename(outputPath));
  refuseSqliteSidecars(target);
  return target;
}

function refuseSqliteSidecars(path: string): void {
  for (const suffix of SQLITE_SIDECARS) {
    if (lstatSync(`${path}${suffix}`, { throwIfNoEntry: false })) {
      throw new OperationNotAppliedError(
        422,
        "validation_error",
        `refusing to use ${path} with a SQLite ${suffix} sidecar; name another --output`,
      );
    }
  }
}

function publishRestore(staged: string, outputPath: string): void {
  const db = new DatabaseSync(staged);
  try {
    if (db.prepare("pragma journal_mode = delete").get()?.journal_mode !== "delete") {
      throw new Error("could not make the restored SQLite database standalone");
    }
  } finally {
    db.close();
  }
  refuseSqliteSidecars(staged);
  chmodSync(staged, 0o600);
  refuseSqliteSidecars(outputPath);
  try {
    linkSync(staged, outputPath);
  } catch (err) {
    if (errorCode(err) !== "EEXIST") throw err;
    throw new OperationNotAppliedError(
      422,
      "validation_error",
      `${outputPath} already exists; name another --output`,
    );
  }
}

function liveDatabaseSize(path: string): number {
  try {
    return statSync(path).size;
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      throw new ApiError(404, "not_found", `no database file at ${path}`);
    }
    throw err;
  }
}

export const backupOperations: Operation[] = [
  defineOperation({
    id: "backup.status",
    propertyScope: "refused",
    summary: "Report the database file, its size and the replication configuration",
    risk: "read",
    localOnly: true,
    instanceWide: true,
    cli: ["backup", "status"],
    unpaginated: true,
    handler: async (ctx) => {
      const databasePath = ctx.config.TANGERINE_DB_PATH;
      const settings = litestreamSettings(ctx.config);
      return {
        databasePath,
        sizeBytes: liveDatabaseSize(databasePath),
        replicationConfigured: settings.configured,
        configPath: settings.configPath,
        schemaVersion: await appliedSchemaVersion(ctx.db),
      };
    },
  }),

  defineOperation({
    id: "backup.verify",
    propertyScope: "refused",
    summary: "Restore the newest replica into a scratch directory and check it",
    risk: "read",
    localOnly: true,
    instanceWide: true,
    cli: ["backup", "verify"],
    handler: async (ctx) => {
      const configPath = restoreConfigPath(ctx.config);
      const dir = mkdtempSync(join(tmpdir(), "tangerine-verify-"));
      const outputPath = join(dir, "restored.db");
      try {
        return restoreAndCheck({ configPath, livePath: ctx.config.TANGERINE_DB_PATH, outputPath });
      } catch (err) {
        throw restoreFailure(outputPath, err);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  }),

  defineOperation({
    id: "backup.restore",
    propertyScope: "refused",
    summary: "Restore the newest replica to a new path and check it",
    risk: "destructive",
    notIdempotent: "instance-wide",
    transactional: false,
    localOnly: true,
    instanceWide: true,
    cli: ["backup", "restore"],
    flags: z.object({ output: z.string().trim().min(1) }),
    plan: async (ctx, input) => ({
      outputPath: resolve(input.output),
      livePath: ctx.config.TANGERINE_DB_PATH,
    }),
    handler: async (ctx, input) => {
      const livePath = ctx.config.TANGERINE_DB_PATH;
      const outputPath = resolve(input.output);
      let dir: string | undefined;
      try {
        const configPath = restoreConfigPath(ctx.config);
        const target = resolveRestoreTarget(livePath, outputPath);
        dir = mkdtempSync(join(dirname(target), ".tangerine-restore-"));
        const staged = join(dir, "restored.db");
        const report = restoreAndCheck({ configPath, livePath, outputPath: staged });
        if (!report.ok) throw new RestoreValidationError(report);
        publishRestore(staged, target);
        return report;
      } catch (err) {
        throw restoreFailure(outputPath, err);
      } finally {
        if (dir !== undefined) {
          try {
            rmSync(dir, { recursive: true, force: true });
          } catch (err) {
            ctx.log.warn(
              { dir, code: errorCode(err) },
              "could not clean up the restore scratch directory",
            );
          }
        }
      }
    },
  }),

  defineOperation({
    id: "migrate.status",
    propertyScope: "refused",
    summary: "Compare the applied migrations with the journal",
    risk: "read",
    localOnly: true,
    instanceWide: true,
    cli: ["migrate", "status"],
    unpaginated: true,
    handler: async (ctx) => {
      const applied = await appliedMigrationCount(ctx.db);
      const journal = migrationTags().length;
      return { applied, journal, agree: applied === journal };
    },
  }),
];
