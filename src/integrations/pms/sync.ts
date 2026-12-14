import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../../db/client.js";
import {
  externalIds,
  type PmsConnection,
  pmsConnections,
  pmsCredentials,
  workOrders,
} from "../../db/schema.js";
import { conflict } from "../../http/errors.js";
import type { Logger } from "../../logger.js";
import type { Metrics } from "../../metrics.js";
import { recordFailure, startSpan } from "../../telemetry/trace.js";
import { recordUsage } from "../../telemetry/usage.js";
import { enqueueWorkOrderUpdated } from "../../webhooks/enqueue.js";
import {
  eventForStatus,
  type TransitionLog,
  transition,
} from "../../work-orders/work-order-lifecycle.js";
import { runLoop } from "../../workers/loop.js";
import { type ApplyCounts, applyPage, emptyCounts, sweepUnseen } from "./apply.js";
import { type CredentialKeyring, openCredential } from "./credentials.js";
import {
  type ConnectorContext,
  ConnectorError,
  type ConnectorErrorKind,
  MIRRORED_ENTITIES,
  type MirroredEntity,
  type PmsConnector,
  type PullPage,
  type SyncCursor,
  type WorkOrderOutcome,
} from "./types.js";

export type ConnectorRegistry = ReadonlyMap<string, PmsConnector>;

export type PmsSyncDeps = {
  db: Db;
  log: Logger;
  metrics: Metrics;
  registry: ConnectorRegistry;
  keyring: CredentialKeyring;
  fetchImpl?: typeof fetch;
};

export const SYNC_LEASE_MS = 5 * 60_000;
export const FULL_PASS_INTERVAL_MS = 24 * 60 * 60_000;
const DEFAULT_POLL_MS = 15 * 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
const OUTCOME_LOOKUPS_PER_PASS = 50;

type SyncState = {
  mappingVersion?: number;
  cursors?: Record<string, SyncCursor>;
};

type Claimed = { connection: PmsConnection; token: string; startedAt: Date };

class LeaseLost extends Error {}

export async function processOneConnection(deps: PmsSyncDeps): Promise<boolean> {
  const claimed = await claim(deps.db);
  if (!claimed) return false;
  const { connection } = claimed;
  const log = deps.log.child({
    connectionId: connection.id,
    orgId: connection.orgId,
    kind: connection.kind,
  });
  const connector = deps.registry.get(connection.kind);
  const startedAt = performance.now();
  const span = startSpan("pms.sync", { kind: connection.kind });
  let records = 0;
  let outcome: "ok" | "error" | "skipped" = "ok";
  try {
    if (!connector) throw new Error(`no connector registered for kind ${connection.kind}`);
    const stored = await loadCredential(deps, connection);
    let credential = stored;
    if (connection.kind === "buildium") {
      try {
        credential = connector.parseCredential(stored);
      } catch (err) {
        if (err instanceof ConnectorError) throw err;
        throw new ConnectorError(
          "auth",
          "Stored Buildium credential is invalid; rotate the credential",
        );
      }
    }
    records = await runPass(deps, log, claimed, connector, credential);
    deps.metrics.pmsSyncRuns.add(1, { kind: connection.kind, outcome: "ok" });
  } catch (err) {
    outcome = "error";
    recordFailure(span, err);
    if (err instanceof LeaseLost) {
      log.warn("sync lease lost; another worker owns the connection");
      records = 0;
      outcome = "skipped";
      return true;
    }
    await fail(deps.db, claimed, err, log);
    deps.metrics.pmsSyncRuns.add(1, {
      kind: connection.kind,
      outcome: err instanceof ConnectorError ? err.kind : "error",
    });
  } finally {
    span.setAttributes({ outcome });
    span.end();
    recordUsage("tangerine.pms.sync", {
      kind: connection.kind,
      outcome,
      records: Math.min(records, 1_000_000),
      duration_ms: Math.min(Math.round(performance.now() - startedAt), 1_800_000),
    });
  }
  return true;
}

async function runPass(
  deps: PmsSyncDeps,
  log: Logger,
  claimed: Claimed,
  connector: PmsConnector,
  credential: unknown,
): Promise<number> {
  const { connection, token, startedAt } = claimed;
  if (
    connector.capabilities.atomicSnapshot &&
    Object.values(connector.capabilities.mirror).some(
      (capability) => capability.feed.kind !== "snapshot",
    )
  )
    throw new ConnectorError("invalid", "atomic snapshot requires snapshot feeds");
  const state = connection.syncState as SyncState;
  const full =
    connection.syncFullRequested ||
    state.mappingVersion !== connector.mappingVersion ||
    !connection.lastFullSyncAt ||
    startedAt.getTime() - connection.lastFullSyncAt.getTime() >= FULL_PASS_INTERVAL_MS;
  const scope = { orgId: connection.orgId, connectionId: connection.id, pass: connection.syncPass };
  const abort = new AbortController();
  const ctx: ConnectorContext = {
    accountRef: connection.accountRef,
    credential,
    log,
    signal: abort.signal,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    onHttpResult: (statusClass) =>
      deps.metrics.pmsRequests.add(1, { kind: connection.kind, status_class: statusClass }),
  };
  const cursors: Record<string, SyncCursor> = { ...(full ? {} : state.cursors) };
  const pulled: { entity: MirroredEntity; entityFull: boolean; counts: ApplyCounts }[] = [];
  const snapshotPages: { entity: MirroredEntity; page: PullPage; counts: ApplyCounts }[] = [];
  for (const entity of MIRRORED_ENTITIES) {
    const capability = connector.capabilities.mirror[entity];
    if (!capability) continue;
    const entityFull = full || capability.feed.kind === "snapshot";
    const counts: ApplyCounts = emptyCounts();
    pulled.push({ entity, entityFull, counts });
    for await (const page of connector.pull(
      ctx,
      entity,
      entityFull ? "full" : "incremental",
      entityFull ? null : (cursors[entity] ?? null),
    )) {
      if (page.cursor) cursors[entity] = page.cursor;
      if (connector.capabilities.atomicSnapshot) {
        await deps.db.transaction((tx) => renew(tx, connection.id, token));
        snapshotPages.push({ entity, page, counts });
        continue;
      }
      const transitions: TransitionLog[] = [];
      await deps.db.transaction(async (tx) => {
        await renew(tx, connection.id, token);
        await applyPage(tx, scope, entity, page, counts, transitions);
        await tx
          .update(pmsConnections)
          .set({
            syncState: { mappingVersion: state.mappingVersion, cursors },
            ...(counts.restored > 0 ? { syncFullRequested: true, syncNextAt: new Date() } : {}),
          })
          .where(eq(pmsConnections.id, connection.id));
      });
      for (const item of transitions)
        log.info({ machine: "work-order", ...item }, "lifecycle transition");
    }
  }
  const transitions: TransitionLog[] = [];
  await deps.db.transaction(async (tx) => {
    await renew(tx, connection.id, token);
    for (const { entity, page, counts } of snapshotPages) {
      await applyPage(tx, scope, entity, page, counts, transitions);
    }
    for (const { entity, entityFull, counts } of pulled) {
      if (entityFull) counts.gone += (await sweepUnseen(tx, scope, entity)).length;
    }
    if (snapshotPages.length > 0 && pulled.some(({ counts }) => counts.restored > 0)) {
      await tx
        .update(pmsConnections)
        .set({ syncFullRequested: true, syncNextAt: new Date() })
        .where(eq(pmsConnections.id, connection.id));
    }
  });
  for (const item of transitions)
    log.info({ machine: "work-order", ...item }, "lifecycle transition");
  if (connector.workOrderOutcome && pulled.some((p) => p.entity === "work_order")) {
    await resolveVanished(deps, log, ctx, connector, token, connection.id);
  }
  let records = 0;
  for (const { entity, entityFull, counts } of pulled) {
    for (const [action, n] of Object.entries(counts)) {
      if (n > 0) deps.metrics.pmsSyncRecords.add(n, { kind: connection.kind, entity, action });
      records += n;
    }
    log.info({ entity, mode: entityFull ? "full" : "incremental", ...counts }, "pms entity synced");
  }
  const pollMs = Math.min(
    ...Object.values(connector.capabilities.mirror).map((c) =>
      c.feed.kind === "manual"
        ? Number.POSITIVE_INFINITY
        : "pollMs" in c.feed
          ? c.feed.pollMs
          : c.feed.fallbackPollMs,
    ),
    DEFAULT_POLL_MS,
  );
  await deps.db.transaction(async (tx) => {
    await renew(tx, connection.id, token);
    await tx
      .update(pmsConnections)
      .set({
        syncState: { mappingVersion: connector.mappingVersion, cursors },
        lastSyncedAt: new Date(),
        ...(full ? { lastFullSyncAt: startedAt, syncFullRequested: false } : {}),
        syncAttempts: 0,
        lastError: null,
        syncNextAt: nextUnlessRefreshed(connection, pollMs),
        syncLeaseUntil: null,
        syncLeaseToken: null,
      })
      .where(eq(pmsConnections.id, connection.id));
  });
  return records;
}

async function resolveVanished(
  deps: PmsSyncDeps,
  log: Logger,
  ctx: ConnectorContext,
  connector: PmsConnector,
  token: string,
  connectionId: string,
): Promise<void> {
  const vanished = await deps.db
    .select({
      mappingId: externalIds.id,
      localId: externalIds.localId,
      externalId: externalIds.externalId,
    })
    .from(externalIds)
    .innerJoin(workOrders, eq(workOrders.id, externalIds.localId))
    .where(
      and(
        eq(externalIds.connectionId, connectionId),
        eq(externalIds.entity, "work_order"),
        isNotNull(externalIds.goneAt),
        inArray(workOrders.status, ["open", "assigned", "in_progress"]),
      ),
    )
    .orderBy(asc(externalIds.outcomeCheckedAt), asc(externalIds.goneAt), asc(externalIds.id))
    .limit(OUTCOME_LOOKUPS_PER_PASS);
  for (const order of vanished) {
    let outcome: WorkOrderOutcome | undefined;
    try {
      outcome = await connector.workOrderOutcome?.(ctx, order.externalId);
    } catch (err) {
      if (err instanceof ConnectorError && (err.kind === "auth" || err.kind === "rate_limited")) {
        throw err;
      }
      log.warn(
        { workOrderId: order.localId, operation: "work_order_outcome", ...failureDetails(err) },
        "work order outcome lookup failed; retrying next pass",
      );
    }
    const transitionLog = await deps.db.transaction(async (tx) => {
      await renew(tx, connectionId, token);
      await tx
        .update(externalIds)
        .set({ outcomeCheckedAt: new Date() })
        .where(eq(externalIds.id, order.mappingId));
      if (!outcome || outcome === "open") return;
      const [current] = await tx
        .select({ status: workOrders.status })
        .from(workOrders)
        .where(eq(workOrders.id, order.localId));
      const next = outcome === "resolved" ? "resolved" : "canceled";
      const event = eventForStatus(next);
      if (current) {
        const decision = transition(current.status, event);
        if (!decision.ok) throw conflict(decision.reason.message);
        if (decision.to !== next) throw conflict("invalid work order transition");
      }
      const [updated] = await tx
        .update(workOrders)
        .set({ status: next })
        .where(
          and(
            eq(workOrders.id, order.localId),
            current ? eq(workOrders.status, current.status) : undefined,
          ),
        )
        .returning();
      if (current && !updated) throw conflict("work order status changed concurrently");
      if (updated && current) {
        if (current.status !== updated.status)
          await enqueueWorkOrderUpdated(tx, updated, ["status"]);
        return { id: updated.id, from: current.status, event, to: updated.status, actor: "pms" };
      }
    });
    if (transitionLog)
      log.info({ machine: "work-order", ...transitionLog }, "lifecycle transition");
  }
}

async function claim(db: Db): Promise<Claimed | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(pmsConnections)
      .where(
        and(
          eq(pmsConnections.status, "active"),
          lte(pmsConnections.syncNextAt, new Date()),
          or(isNull(pmsConnections.syncLeaseUntil), lte(pmsConnections.syncLeaseUntil, new Date())),
        ),
      )
      .orderBy(pmsConnections.syncNextAt)
      .limit(1);
    if (!row) return null;
    const token = randomUUID();
    const startedAt = new Date();
    const [leased] = await tx
      .update(pmsConnections)
      .set({
        syncLeaseToken: token,
        identityGeneration: sql`${pmsConnections.identityGeneration} + 1`,
        syncPass: sql`${pmsConnections.syncPass} + 1`,
        syncLeaseUntil: new Date(Date.now() + SYNC_LEASE_MS),
        syncAttempts: row.syncAttempts + 1,
      })
      .where(eq(pmsConnections.id, row.id))
      .returning();
    if (!leased) throw new Error("sync claim update returned no row");
    return { connection: leased, token, startedAt };
  });
}

async function renew(tx: Tx, connectionId: string, token: string): Promise<void> {
  const [row] = await tx
    .update(pmsConnections)
    .set({ syncLeaseUntil: new Date(Date.now() + SYNC_LEASE_MS) })
    .where(and(eq(pmsConnections.id, connectionId), eq(pmsConnections.syncLeaseToken, token)))
    .returning({ id: pmsConnections.id });
  if (!row) throw new LeaseLost();
}

function nextUnlessRefreshed(connection: PmsConnection, delayMs: number) {
  return sql`case when ${pmsConnections.syncNextAt} = ${connection.syncNextAt} then ${new Date(Date.now() + delayMs).getTime()} else ${pmsConnections.syncNextAt} end`;
}

async function loadCredential(deps: PmsSyncDeps, connection: PmsConnection): Promise<unknown> {
  const [row] = await deps.db
    .select()
    .from(pmsCredentials)
    .where(eq(pmsCredentials.connectionId, connection.id));
  if (!row) throw new ConnectorError("auth", "the connection has no credential");
  return openCredential(
    deps.keyring,
    { orgId: connection.orgId, connectionId: connection.id },
    row,
  );
}

async function fail(db: Db, claimed: Claimed, err: unknown, log: Logger): Promise<void> {
  const { connection, token } = claimed;
  const failure = failureDetails(err);
  const auth = err instanceof ConnectorError && err.kind === "auth";
  const rateLimited = err instanceof ConnectorError && err.kind === "rate_limited";
  const retryAfterMs = rateLimited
    ? (err.opts.retryAfterMs ?? 60_000)
    : Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** Math.max(0, connection.syncAttempts - 1));
  log[auth ? "error" : "warn"]({ ...failure, operation: "sync", retryAfterMs }, "pms sync failed");
  await db
    .update(pmsConnections)
    .set({
      lastError: failure.error,
      ...(auth ? { status: "auth_failed" as const } : {}),
      ...(rateLimited ? { syncAttempts: sql`max(${pmsConnections.syncAttempts} - 1, 0)` } : {}),
      syncNextAt: nextUnlessRefreshed(connection, retryAfterMs),
      syncLeaseUntil: null,
      syncLeaseToken: null,
    })
    .where(and(eq(pmsConnections.id, connection.id), eq(pmsConnections.syncLeaseToken, token)));
}

const CONNECTOR_FAILURES: Record<ConnectorErrorKind, string> = {
  auth: "PMS authentication failed",
  rate_limited: "PMS rate limited",
  unavailable: "PMS unavailable",
  invalid: "PMS response invalid",
  not_found: "PMS resource not found",
};

function failureDetails(err: unknown) {
  if (err instanceof ConnectorError && Object.hasOwn(CONNECTOR_FAILURES, err.kind)) {
    const statusCode = err.opts.statusCode;
    const status =
      typeof statusCode === "number" &&
      Number.isInteger(statusCode) &&
      statusCode >= 100 &&
      statusCode <= 599
        ? statusCode
        : undefined;
    const method = err.opts.method === "GET" ? "GET" : undefined;
    const message =
      err.opts.code === "buildium_opt_in_required"
        ? "Buildium requires experimental: true in its credential"
        : CONNECTOR_FAILURES[err.kind];
    return {
      failureKind: err.kind,
      error: `${message}${status === undefined ? "" : ` (HTTP${method ? ` ${method}` : ""} ${status})`}`,
      ...(method ? { method } : {}),
      ...(status === undefined ? {} : { statusCode: status }),
    };
  }
  if (err instanceof Error && err.name === "AbortError") {
    return { failureKind: "canceled", error: "PMS request canceled" };
  }
  const cause = err instanceof Error && err.cause !== undefined ? err.cause : err;
  const code =
    typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
  const sqlstate = typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
  return {
    failureKind: "internal",
    error: sqlstate
      ? `internal error during sync (SQLSTATE ${sqlstate})`
      : "internal error during sync",
    ...(sqlstate ? { sqlstate } : {}),
  };
}

export async function requestSync(
  db: Db,
  connectionId: string,
  opts: { full?: boolean } = {},
): Promise<void> {
  await db
    .update(pmsConnections)
    .set({ syncNextAt: new Date(), ...(opts.full ? { syncFullRequested: true } : {}) })
    .where(and(eq(pmsConnections.id, connectionId), inArray(pmsConnections.status, ["active"])));
}

export function startPmsSyncWorker(
  deps: PmsSyncDeps,
  opts: { pollMs: number; signal: AbortSignal },
): Promise<void> {
  return runLoop({
    name: "pms-sync",
    log: deps.log,
    pollMs: opts.pollMs,
    signal: opts.signal,
    tick: async () => ((await processOneConnection(deps)) ? "worked" : "idle"),
  });
}
