import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { type AsyncRemoteCallback, drizzle } from "drizzle-orm/sqlite-proxy";
import { ApiError } from "../http/errors.js";
import { checkManagedWriteDeadline, managedWriteIdentity } from "../http/managed-write.js";
import type { Logger } from "../logger.js";
import * as schema from "./schema.js";

class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

/**
 * `node:sqlite` binds only null, numbers, bigints, strings and byte arrays. A Date becomes epoch
 * milliseconds, which is how every timestamp column is stored, and a boolean becomes 0 or 1.
 */
function bindable(value: unknown): SQLInputValue {
  if (value === undefined) return null;
  // Postgres rejected NUL bytes in text; SQLite stores them and then truncates comparisons and
  // JSON in surprising places, so the boundary keeps the old contract. `22021` is the SQLSTATE
  // the error would have carried, and the sync worker records it without the value.
  if (typeof value === "string" && value.includes("\u0000")) {
    throw Object.assign(new Error("invalid byte sequence: NUL is not allowed in text"), {
      code: "22021",
    });
  }
  if (value instanceof Date) return value.getTime();
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value !== null && typeof value === "object" && !(value instanceof Uint8Array)) {
    return JSON.stringify(value);
  }
  return value as SQLInputValue;
}

type ActiveTransaction = { transaction: (fn: unknown) => Promise<unknown> };

const afterCommit = new AsyncLocalStorage<Array<() => void>>();

export function runAfterCommit(fn: () => void): void {
  const pending = afterCommit.getStore();
  if (pending) pending.push(fn);
  else fn();
}

/**
 * `SQLITE_BUSY`, `SQLITE_LOCKED` and `SQLITE_BUSY_RECOVERY`: a lock another process holds, which
 * waiting can clear. `SQLITE_BUSY_SNAPSHOT` is deliberately absent because it means this transaction's
 * snapshot is stale, and re-running one statement cannot fix that.
 */
const BUSY = new Set([5, 6, 261]);
const BUSY_TIMEOUT_MS = 10_000;
const TRANSACTION_TIMEOUT_MS = 60_000;

export function isBusyError(err: unknown): boolean {
  const code = (err as { errcode?: unknown }).errcode;
  return typeof code === "number" && BUSY.has(code);
}

export function startWalCheckpoint(
  run: () => Promise<void>,
  intervalMs: number,
  onError?: (err: unknown) => void,
): () => void {
  const timer = setInterval(() => {
    run().catch((err) => onError?.(err));
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export function checkpointDeferringBusy(
  checkpoint: () => Promise<void>,
  log: Pick<Logger, "warn">,
): () => Promise<void> {
  return async () => {
    try {
      await checkpoint();
    } catch (err) {
      if (!isBusyError(err)) log.warn({ err }, "wal checkpoint failed");
    }
  };
}

export function closeAfterFinalCheckpoint(handle: {
  stopCheckpoint: (() => void) | null;
  finalCheckpoint: (() => Promise<void>) | null;
  close: () => void;
}): () => Promise<void> {
  return async () => {
    handle.stopCheckpoint?.();
    if (handle.finalCheckpoint) await handle.finalCheckpoint();
    handle.close();
  };
}

export function createSqlite(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const sqlite = new DatabaseSync(path);
  // SQLite's own `lower()` folds ASCII only. Search compares text case-insensitively, so the
  // fold is registered from JS, which handles every script.
  sqlite.function("casefold", { deterministic: true }, (value) =>
    Array.from(String(value), (character) =>
      character === "ı" ? character : character.toLowerCase().toUpperCase(),
    ).join(""),
  );
  // A short busy wait only while opening: switching a new file to WAL needs the write lock
  // briefly. Runtime uses the async retry below instead, because `busy_timeout` sleeps on the
  // main thread and would stall every other handle in this process.
  sqlite.exec("pragma busy_timeout = 2000");
  sqlite.exec("pragma journal_mode = wal");
  sqlite.exec("pragma synchronous = normal");
  sqlite.exec("pragma foreign_keys = on");
  sqlite.exec("pragma journal_size_limit = 67108864");
  sqlite.exec("pragma temp_store = memory");
  sqlite.exec("pragma busy_timeout = 0");

  const checkManagedWriteKey = () => {
    const identity = managedWriteIdentity();
    if (!identity?.keyId) return;
    checkManagedWriteDeadline();
    if (
      identity.keyMonotonicExpiresAt !== undefined &&
      performance.now() >= identity.keyMonotonicExpiresAt
    ) {
      throw new ApiError(401, "managed_key_invalid", "managed API key is unavailable");
    }
    const row = sqlite
      .prepare(`select k.expires_at as expires_at from api_keys k
      where k.id = ? and k.org_id = ? and k.revoked_at is null
      and exists (select 1 from service_issuances s where s.key_id = k.id and s.org_id = k.org_id)`)
      .get(identity.keyId, identity.orgId ?? "");
    if (!row) throw new ApiError(401, "managed_key_invalid", "managed API key is unavailable");
    const expiresAt = row.expires_at === null ? null : Number(row.expires_at);
    if (expiresAt !== null) {
      if (!Number.isFinite(expiresAt)) {
        throw new ApiError(401, "managed_key_invalid", "managed API key is unavailable");
      }
      const remaining = expiresAt - Date.now();
      identity.keyMonotonicExpiresAt = Math.min(
        identity.keyMonotonicExpiresAt ?? Infinity,
        performance.now() + Math.max(remaining, 0),
      );
      if (remaining <= 0 || performance.now() >= identity.keyMonotonicExpiresAt) {
        throw new ApiError(401, "managed_key_invalid", "managed API key is unavailable");
      }
    }
  };

  const withBusyRetry = async <T>(run: () => T, budgetMs: number): Promise<T> => {
    const startedAt = Date.now();
    for (;;) {
      try {
        return run();
      } catch (err) {
        const code = (err as { errcode?: unknown }).errcode;
        if (typeof code !== "number" || !BUSY.has(code) || Date.now() - startedAt > budgetMs) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 10));
      }
    }
  };

  /**
   * Drizzle's proxy callback. Its type says every method returns `{ rows: any[] }`, but for
   * `get` the session passes `rows` straight to `mapGetResult`, which treats it as the row
   * itself; so `get` returns a one-element array where the caller read expects a list of rows.
   * The cast at the drizzle call is that one difference.
   */
  let savepointSequence = 0;
  const savepointName = new AsyncLocalStorage<string>();
  const proxy = async (
    query: string,
    params: unknown[],
    method: "run" | "all" | "get" | "values",
  ): Promise<{ rows: unknown[] }> => {
    const name = savepointName.getStore();
    if (name) {
      query = query.replace(
        /^(savepoint|release savepoint|rollback to savepoint) sp\d+$/i,
        `$1 ${name}`,
      );
    }
    const statement = sqlite.prepare(query);
    // Drizzle maps builder results by column position, so rows come back as arrays.
    statement.setReturnArrays(true);
    const bound = params.map(bindable);
    const budget = /^\s*(begin|commit|rollback)/i.test(query)
      ? TRANSACTION_TIMEOUT_MS
      : BUSY_TIMEOUT_MS;
    if (method === "run") {
      await withBusyRetry(() => {
        if (/^\s*commit\b/i.test(query)) {
          checkManagedWriteKey();
          checkManagedWriteDeadline();
        }
        return statement.run(...bound);
      }, budget);
      return { rows: [] };
    }
    if (method === "get") {
      const row = await withBusyRetry(() => statement.get(...bound), budget);
      return { rows: row as unknown as unknown[] };
    }
    return { rows: await withBusyRetry(() => statement.all(...bound), budget) };
  };

  const mutex = new Mutex();
  const inTransaction = new AsyncLocalStorage<true>();
  const activeTx = new AsyncLocalStorage<ActiveTransaction>();

  const db = drizzle(
    (async (query: string, params: unknown[], method: "run" | "all" | "get" | "values") => {
      if (inTransaction.getStore()) return proxy(query, params, method);
      return mutex.run(() => proxy(query, params, method));
    }) as unknown as AsyncRemoteCallback,
    { schema },
  );

  const runTransaction = db.transaction.bind(db) as (
    fn: (tx: ActiveTransaction) => Promise<unknown>,
    config?: { behavior?: "deferred" | "immediate" | "exclusive" },
  ) => Promise<unknown>;
  const wrapTransaction = (tx: ActiveTransaction): ActiveTransaction => {
    const transaction = tx.transaction.bind(tx);
    const savepoints = new Mutex();
    tx.transaction = async (fn: unknown) => {
      const parent = afterCommit.getStore();
      return savepoints.run(async () => {
        const pending: Array<() => void> = [];
        const result = await savepointName.run(`tangerine_sp_${++savepointSequence}`, () =>
          transaction((inner: ActiveTransaction) =>
            activeTx.run(wrapTransaction(inner), () =>
              afterCommit.run(pending, () =>
                (fn as (tx: ActiveTransaction) => Promise<unknown>)(inner),
              ),
            ),
          ),
        );
        parent?.push(...pending);
        return result;
      });
    };
    return tx;
  };
  db.transaction = ((
    fn: (tx: ActiveTransaction) => Promise<unknown>,
    config?: { behavior?: "deferred" | "immediate" | "exclusive" },
  ) => {
    const active = activeTx.getStore();
    if (active) return active.transaction(fn);
    return mutex.run(() =>
      inTransaction.run(true, async () => {
        const pending: Array<() => void> = [];
        let result: unknown;
        try {
          result = await runTransaction(
            (tx) =>
              activeTx.run(wrapTransaction(tx), () =>
                afterCommit.run(pending, () => {
                  checkManagedWriteKey();
                  return fn(tx);
                }),
              ),
            { behavior: "immediate", ...config },
          );
        } catch (err) {
          const cause = err instanceof Error ? err.cause : undefined;
          if (
            cause instanceof ApiError &&
            ["managed_assertion_expired", "managed_key_invalid"].includes(cause.code)
          )
            throw cause;
          throw err;
        }
        for (const run of pending) run();
        return result;
      }),
    );
  }) as typeof db.transaction;

  /**
   * Shrinks the WAL back to nothing. SQLite appends to the WAL until it passes 1000 pages (~4 MB),
   * checkpoints, and leaves the file at that high-water mark, so a burst of writes would keep its
   * bytes allocated forever. Runs through the mutex because a checkpoint that lands inside a write
   * transaction reports `busy` and does nothing; the pragma's result is read rather than discarded
   * so that case is distinguishable from a checkpoint that worked.
   */
  const checkpoint = async (): Promise<void> => {
    await mutex.run(async () => {
      const row = sqlite.prepare("pragma wal_checkpoint(truncate)").get() as
        | { busy?: number }
        | undefined;
      if (row?.busy) throw Object.assign(new Error("wal_checkpoint is busy"), { errcode: 5 });
    });
  };

  return { db, sqlite, checkpoint };
}
