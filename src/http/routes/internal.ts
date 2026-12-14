import { OpenAPIHono } from "@hono/zod-openapi";
import { and, asc, desc, isNotNull, ne, or, type SQL, sql } from "drizzle-orm";
import { retellBindingsSchema } from "../../config.js";
import type { Db } from "../../db/client.js";
import { appliedSchemaVersion } from "../../db/migrate.js";
import { calls, organizations } from "../../db/schema.js";
import type { Deps } from "../../deps.js";
import { bindingLine } from "../../retell/bindings.js";
import type { Env } from "../app.js";
import { ApiError, badRequest, safeError } from "../errors.js";
import { internalAuth } from "../internal-auth.js";
import { type Cursor, cursorFromQuery, encodeCursor } from "../pagination.js";
import { databaseReady } from "./system.js";

export const MAX_USAGE_LIMIT = 500;

export const USAGE_CURSOR_OVERLAP_MS = 60 * 60 * 1000;

function limitFromQuery(raw: string | undefined): number {
  if (raw === undefined || raw === "") return MAX_USAGE_LIMIT;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) throw badRequest("invalid limit");
  return Math.min(parsed, MAX_USAGE_LIMIT);
}

function afterCursor(cursor: Cursor | null): SQL | undefined {
  if (!cursor) return undefined;
  return sql`(${calls.updatedAt}, ${calls.id}) > (${cursor.createdAt.getTime()}, ${cursor.id})`;
}

function repairWindow(cursor: Cursor | null): SQL | undefined {
  if (!cursor) return undefined;
  const boundary = new Date(cursor.createdAt.getTime() - USAGE_CURSOR_OVERLAP_MS);
  return and(
    sql`${calls.updatedAt} >= ${boundary.getTime()}`,
    sql`(${calls.updatedAt}, ${calls.id}) <= (${cursor.createdAt.getTime()}, ${cursor.id})`,
  );
}

type UsageRow = {
  callId: string;
  channel: "voice" | "sms" | "web_chat";
  endedAt: Date | null;
  durationSeconds: number | null;
  messageCount: number | null;
  updatedAt: Date;
};

const usageColumns = {
  callId: calls.id,
  channel: calls.channel,
  endedAt: calls.endedAt,
  durationSeconds: calls.durationSeconds,
  // `calls.id` is written out: drizzle renders a lone column unqualified, and inside the
  // subquery an unqualified `id` would resolve to `call_turns.id`.
  messageCount: sql<number | null>`case when ${calls.channel} = 'voice' then null else (
    select count(*) from call_turns
    where call_turns.call_id = calls.id and call_turns.role in ('caller', 'agent')
  ) end`,
  updatedAt: calls.updatedAt,
};

function selectUsage(
  db: Db,
  where: SQL | undefined,
  direction: "asc" | "desc",
  limit: number,
  repairOrder = false,
): Promise<UsageRow[]> {
  const order = repairOrder
    ? [asc(calls.endedAt), asc(calls.id)]
    : direction === "asc"
      ? [asc(calls.updatedAt), asc(calls.id)]
      : [desc(calls.updatedAt), desc(calls.id)];
  return db
    .select(usageColumns)
    .from(calls)
    .where(where)
    .orderBy(...order)
    .limit(limit);
}

function compareUsage(left: UsageRow, right: UsageRow): number {
  const byTime = left.updatedAt.getTime() - right.updatedAt.getTime();
  if (byTime !== 0) return byTime;
  return left.callId < right.callId ? -1 : left.callId > right.callId ? 1 : 0;
}

function usageRow(row: {
  callId: string;
  channel: "voice" | "sms" | "web_chat";
  endedAt: Date | null;
  durationSeconds: number | null;
  messageCount: number | null;
  updatedAt: Date;
}) {
  return {
    callId: row.callId,
    channel: row.channel,
    endedAt: row.endedAt?.toISOString() ?? null,
    durationSeconds: row.durationSeconds,
    messageCount: row.messageCount,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function internalRoutes(deps: Deps): OpenAPIHono<Env> {
  const log = deps.log.child({ module: "http.internal" });
  const router = new OpenAPIHono<Env>();

  router.use("*", internalAuth(deps.config.INTERNAL_API_TOKEN));

  router.get("/usage", async (c) => {
    const cursor = cursorFromQuery(c.req.query("cursor"));
    const limit = limitFromQuery(c.req.query("limit"));
    const repairAfterRaw = c.req.query("repairAfter");
    const repairAfter = repairAfterRaw ? cursorFromQuery(repairAfterRaw) : null;
    if (repairAfterRaw !== undefined && !cursor)
      throw badRequest("repair cursor requires a usage cursor");
    const closed = and(
      ne(calls.status, "in_progress"),
      isNotNull(calls.endedAt),
      or(ne(calls.channel, "voice"), isNotNull(calls.durationSeconds)),
    );

    let forward: UsageRow[];
    let repaired: UsageRow[];
    try {
      forward = await selectUsage(deps.db, and(closed, afterCursor(cursor)), "asc", limit + 1);
      repaired = cursor
        ? await selectUsage(
            deps.db,
            and(
              closed,
              repairWindow(cursor),
              repairAfter
                ? sql`(${calls.endedAt}, ${calls.id}) > (${repairAfter.createdAt.getTime()}, ${repairAfter.id})`
                : undefined,
            ),
            repairAfterRaw === undefined ? "desc" : "asc",
            repairAfterRaw === undefined ? limit : limit + 1,
            repairAfterRaw !== undefined,
          )
        : [];
    } catch (err) {
      log.warn({ err: safeError(err) }, "usage export failed: database unavailable");
      throw new ApiError(503, "database_unavailable", "database unavailable");
    }

    const page = forward.slice(0, limit);
    const last = page.at(-1);
    const nextCursor =
      forward.length > limit && last
        ? encodeCursor({ createdAt: last.updatedAt, id: last.callId })
        : null;
    const repairPage = repairAfterRaw === undefined ? repaired : repaired.slice(0, limit);
    const lastRepair = repairPage.at(-1);
    const repairNextCursor =
      repaired.length > limit && lastRepair?.endedAt
        ? encodeCursor({ createdAt: lastRepair.endedAt, id: lastRepair.callId })
        : null;
    const merged = [...repairPage, ...page].sort(compareUsage);
    return c.json(
      {
        calls: merged.map(usageRow),
        nextCursor,
        ...(repairAfterRaw === undefined ? {} : { repairNextCursor }),
      },
      200,
    );
  });

  const lineBindingStatus = () =>
    Promise.all(
      deps.config.RETELL_BINDINGS.map(async (binding) => {
        const result = await bindingLine(deps.db, binding);
        return {
          phoneNumber: binding.phoneNumber,
          line:
            result.state === "loaded"
              ? {
                  lineId: result.snapshot.revision.lineId,
                  revision: result.snapshot.revision.revision,
                }
              : null,
          state: result.state,
          ...(result.state === "loaded" && result.unavailableCollectionIds
            ? { unavailableCollectionIds: result.unavailableCollectionIds }
            : {}),
        };
      }),
    );

  router.put("/line-bindings", async (c) => {
    let raw: unknown;
    try {
      raw = JSON.parse(await c.req.text());
    } catch {
      throw badRequest("invalid JSON");
    }
    const bindings =
      raw && typeof raw === "object" && !Array.isArray(raw) && "bindings" in raw
        ? (raw as { bindings: unknown }).bindings
        : undefined;
    const parsed = retellBindingsSchema.safeParse(JSON.stringify(bindings ?? null));
    if (bindings === undefined || !parsed.success) throw badRequest("invalid bindings");
    const everythingButLine = (binding: (typeof parsed.data)[number]) =>
      JSON.stringify([
        binding.phoneNumber,
        binding.agentId,
        binding.propertyId,
        binding.emergencyTransferNumber ?? null,
      ]);
    const runningBindings = new Set(deps.config.RETELL_BINDINGS.map(everythingButLine));
    if (
      parsed.data.length !== runningBindings.size ||
      parsed.data.some((binding) => !runningBindings.has(everythingButLine(binding)))
    ) {
      throw new ApiError(
        409,
        "bindings_changed",
        "only line revisions can change while the cell runs",
      );
    }
    deps.config.RETELL_BINDINGS = parsed.data;
    const lineBindings = await lineBindingStatus();
    log.info({ bindings: lineBindings.length }, "line bindings applied without a restart");
    return c.json({ lineBindings }, 200);
  });

  router.get("/status", async (c) => {
    const probe = await databaseReady(deps.db);
    const lineBindings = await lineBindingStatus();
    const shared = {
      telephony: {
        provider: deps.config.TELEPHONY_PROVIDER,
        bindings: deps.config.RETELL_BINDINGS.length,
        lineBindings,
        routingSupported: true,
        expandedWorkflowsSupported: true,
        lineBindingsApplyLive: true,
        previousSocketSecretSupported: true,
        liveCallSessions: deps.liveCallSessions?.() ?? null,
      },
      suspended: deps.config.SERVICE_STATE === "suspended",
    };
    if (!probe.ok) {
      log.warn({ err: safeError(probe.error) }, "status probe failed: database unreachable");
      return c.json(
        {
          ready: false,
          bootstrapped: null,
          orgCount: null,
          schemaVersion: null,
          ...shared,
        },
        200,
      );
    }
    const [org] = await deps.db.select({ count: sql<number>`count(*)` }).from(organizations);
    const orgCount = org?.count ?? 0;
    return c.json(
      {
        ready: true,
        bootstrapped: orgCount === 1,
        orgCount,
        schemaVersion: await appliedSchemaVersion(deps.db),
        ...shared,
      },
      200,
    );
  });

  return router;
}
