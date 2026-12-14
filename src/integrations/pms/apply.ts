import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, lt, notExists, notInArray, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { Tx } from "../../db/client.js";
import {
  externalIds,
  type PmsEntity,
  pmsSyncIssues,
  properties,
  residentPhones,
  residents,
  units,
  workOrders,
} from "../../db/schema.js";
import { conflict } from "../../http/errors.js";
import { enqueueWorkOrderUpdated } from "../../webhooks/enqueue.js";
import {
  eventForStatus,
  type TransitionLog,
  transition,
} from "../../work-orders/work-order-lifecycle.js";
import { normalizePhone } from "./phone.js";
import type { CanonicalRecord, MirroredEntity, PullPage, RecordOf } from "./types.js";

export type ApplyScope = { orgId: string; connectionId: string; pass: number };

export type ApplyCounts = {
  created: number;
  linked: number;
  updated: number;
  unchanged: number;
  gone: number;
  skipped: number;
  restored: number;
};

export const emptyCounts = (): ApplyCounts => ({
  created: 0,
  linked: 0,
  updated: 0,
  unchanged: 0,
  gone: 0,
  skipped: 0,
  restored: 0,
});

const LOCAL_SUFFIX_MARKERS = ["\n\nCaller note (", "\n\nTriage: "];

const LOCAL_TABLES = {
  property: properties,
  unit: units,
  resident: residents,
  work_order: workOrders,
} as const;

type Mapping = { id: string; localId: string; contentHash: string; goneAt: Date | null };

export async function applyPage<E extends MirroredEntity>(
  tx: Tx,
  scope: ApplyScope,
  entity: E,
  page: PullPage<E>,
  counts: ApplyCounts,
  transitions: TransitionLog[] = [],
): Promise<void> {
  for (const record of page.records) {
    await applyRecord(tx, scope, record as CanonicalRecord, counts, transitions);
  }
  if (page.deleted.length === 0) return;
  const gone = await tx
    .update(externalIds)
    .set({ goneAt: new Date() })
    .where(
      and(
        eq(externalIds.connectionId, scope.connectionId),
        eq(externalIds.entity, entity),
        inArray(externalIds.externalId, page.deleted),
        isNull(externalIds.goneAt),
      ),
    )
    .returning({ localId: externalIds.localId, externalId: externalIds.externalId });
  await onGone(tx, scope, entity, gone);
  counts.gone += gone.length;
}

export async function sweepUnseen(
  tx: Tx,
  scope: ApplyScope,
  entity: MirroredEntity,
): Promise<{ localId: string; externalId: string }[]> {
  await tx
    .delete(externalIds)
    .where(
      and(
        eq(externalIds.connectionId, scope.connectionId),
        eq(externalIds.entity, entity),
        notExists(
          tx
            .select({ one: sql`1` })
            .from(LOCAL_TABLES[entity])
            .where(eq(LOCAL_TABLES[entity].id, externalIds.localId)),
        ),
      ),
    );
  const gone = await tx
    .update(externalIds)
    .set({ goneAt: new Date() })
    .where(
      and(
        eq(externalIds.connectionId, scope.connectionId),
        eq(externalIds.entity, entity),
        isNull(externalIds.goneAt),
        lt(externalIds.seenPass, scope.pass),
      ),
    )
    .returning({ localId: externalIds.localId, externalId: externalIds.externalId });
  await onGone(tx, scope, entity, gone);
  return gone;
}

const goneUnitSentinel = (unitLocalId: string): string => `gone:unit:${unitLocalId}`;

async function onGone(
  tx: Tx,
  scope: ApplyScope,
  entity: MirroredEntity,
  gone: { localId: string; externalId: string }[],
): Promise<void> {
  if (gone.length === 0) return;
  const ids = gone.map((g) => g.localId);
  if (entity === "resident") {
    await tx.update(residents).set({ unitId: null }).where(inArray(residents.id, ids));
    return;
  }
  if (entity === "work_order") return;
  const unitIds =
    entity === "unit"
      ? ids
      : (await tx.select({ id: units.id }).from(units).where(inArray(units.propertyId, ids))).map(
          (u) => u.id,
        );
  for (const unitId of unitIds) {
    const detached = await tx
      .update(residents)
      .set({ unitId: null })
      .where(and(eq(residents.orgId, scope.orgId), eq(residents.unitId, unitId)))
      .returning({ id: residents.id });
    if (detached.length > 0) {
      await tx
        .update(externalIds)
        .set({ contentHash: goneUnitSentinel(unitId) })
        .where(
          and(
            eq(externalIds.connectionId, scope.connectionId),
            eq(externalIds.entity, "resident"),
            inArray(
              externalIds.localId,
              detached.map((r) => r.id),
            ),
          ),
        );
    }
  }
  for (const g of gone) {
    await recordIssue(
      tx,
      scope,
      entity,
      g.externalId,
      "gone",
      `the ${entity} is no longer active in the PMS`,
    );
  }
}

async function applyRecord(
  tx: Tx,
  scope: ApplyScope,
  record: CanonicalRecord,
  counts: ApplyCounts,
  transitions: TransitionLog[],
): Promise<void> {
  switch (record.entity) {
    case "property":
      return applyProperty(tx, scope, record, counts);
    case "unit":
      return applyUnit(tx, scope, record, counts);
    case "resident":
      return applyResident(tx, scope, record, counts);
    case "work_order":
      return applyWorkOrder(tx, scope, record, counts, transitions);
  }
}

async function applyProperty(
  tx: Tx,
  scope: ApplyScope,
  record: RecordOf<"property">,
  counts: ApplyCounts,
): Promise<void> {
  const hash = contentHash(record);
  const mapping = await findMapping(tx, scope, "property", record.externalId);
  if (mapping && (await unchanged(tx, scope, mapping, hash, counts))) return;
  if (mapping && mapping.goneAt !== null) {
    counts.restored += 1;
    await reattachResidents(tx, scope, "property", mapping.localId);
  }
  const values = { name: record.name, address: record.address };
  if (mapping) {
    await tx.update(properties).set(values).where(eq(properties.id, mapping.localId));
    return saveMapping(
      tx,
      scope,
      "property",
      record.externalId,
      mapping.localId,
      hash,
      counts,
      "updated",
    );
  }
  const candidates = await tx
    .select({ id: properties.id, address: properties.address })
    .from(properties)
    .where(and(eq(properties.orgId, scope.orgId), unlinked(scope, "property", properties.id)));
  const matches = candidates.filter((p) => sameAddress(p.address, record.address));
  if (matches.length > 1) {
    return ambiguous(tx, scope, "property", record.externalId, matches.length, counts);
  }
  const [match] = matches;
  if (match) {
    await tx.update(properties).set(values).where(eq(properties.id, match.id));
    return saveMapping(tx, scope, "property", record.externalId, match.id, hash, counts, "linked");
  }
  const [row] = await tx
    .insert(properties)
    .values({ orgId: scope.orgId, ...values })
    .returning({ id: properties.id });
  if (!row) throw new Error("property insert returned no row");
  return saveMapping(tx, scope, "property", record.externalId, row.id, hash, counts, "created");
}

async function reattachResidents(
  tx: Tx,
  scope: ApplyScope,
  entity: "unit" | "property",
  localId: string,
): Promise<number> {
  const unitIds =
    entity === "unit"
      ? [localId]
      : (
          await tx
            .select({ id: units.id })
            .from(units)
            .innerJoin(
              externalIds,
              and(
                eq(externalIds.connectionId, scope.connectionId),
                eq(externalIds.entity, "unit"),
                eq(externalIds.localId, units.id),
              ),
            )
            .where(and(eq(units.propertyId, localId), isNull(externalIds.goneAt)))
        ).map((u) => u.id);
  let total = 0;
  for (const unitId of unitIds) {
    const marked = tx
      .select({ id: externalIds.localId })
      .from(externalIds)
      .where(
        and(
          eq(externalIds.connectionId, scope.connectionId),
          eq(externalIds.entity, "resident"),
          eq(externalIds.contentHash, goneUnitSentinel(unitId)),
          isNull(externalIds.goneAt),
        ),
      );
    const rows = await tx
      .update(residents)
      .set({ unitId })
      .where(
        and(
          eq(residents.orgId, scope.orgId),
          isNull(residents.unitId),
          inArray(residents.id, marked),
        ),
      )
      .returning({ id: residents.id });
    if (rows.length > 0) {
      total += rows.length;
      await tx
        .update(externalIds)
        .set({ contentHash: "" })
        .where(
          and(
            eq(externalIds.connectionId, scope.connectionId),
            eq(externalIds.entity, "resident"),
            inArray(
              externalIds.localId,
              rows.map((r) => r.id),
            ),
          ),
        );
    }
  }
  return total;
}

async function applyUnit(
  tx: Tx,
  scope: ApplyScope,
  record: RecordOf<"unit">,
  counts: ApplyCounts,
): Promise<void> {
  const propertyId = await liveLocalId(tx, scope, "property", record.propertyExternalId);
  if (!propertyId) return unmappedParent(tx, scope, "unit", record.externalId, "property", counts);
  const hash = contentHash({ ...record, propertyId });
  const mapping = await findMapping(tx, scope, "unit", record.externalId);
  if (mapping && (await unchanged(tx, scope, mapping, hash, counts))) return;
  if (mapping) {
    if (mapping.goneAt !== null) {
      counts.restored += 1;
      await reattachResidents(tx, scope, "unit", mapping.localId);
    }
    await tx
      .update(units)
      .set({ propertyId, label: record.label })
      .where(eq(units.id, mapping.localId));
    return saveMapping(
      tx,
      scope,
      "unit",
      record.externalId,
      mapping.localId,
      hash,
      counts,
      "updated",
    );
  }
  const candidates = await tx
    .select({ id: units.id, label: units.label })
    .from(units)
    .where(and(eq(units.propertyId, propertyId), unlinked(scope, "unit", units.id)));
  const matches = candidates.filter((u) => sameMirroredUnit(u.label, record.label));
  if (matches.length > 1) {
    return ambiguous(tx, scope, "unit", record.externalId, matches.length, counts);
  }
  const [match] = matches;
  if (match) {
    await tx.update(units).set({ label: record.label }).where(eq(units.id, match.id));
    return saveMapping(tx, scope, "unit", record.externalId, match.id, hash, counts, "linked");
  }
  const [row] = await tx
    .insert(units)
    .values({ propertyId, label: record.label })
    .returning({ id: units.id });
  if (!row) throw new Error("unit insert returned no row");
  return saveMapping(tx, scope, "unit", record.externalId, row.id, hash, counts, "created");
}

async function applyResident(
  tx: Tx,
  scope: ApplyScope,
  record: RecordOf<"resident">,
  counts: ApplyCounts,
): Promise<void> {
  const unitId = await liveLocalId(tx, scope, "unit", record.unitExternalId);
  if (!unitId) return unmappedParent(tx, scope, "resident", record.externalId, "unit", counts);
  const hash = contentHash({ ...record, unitId });
  const mapping = await findMapping(tx, scope, "resident", record.externalId);
  if (mapping && (await unchanged(tx, scope, mapping, hash, counts))) return;
  const phones = record.phones.flatMap((p) => {
    const e164 = normalizePhone(p.raw);
    return e164 ? [{ e164, type: p.type }] : [];
  });
  const [primary, ...additional] = phones;
  const values = {
    unitId,
    name: record.name,
    firstName: record.firstName,
    email: record.email,
    phone: primary?.e164 ?? null,
  };
  let localId = mapping?.localId;
  let action: "updated" | "linked" | "created" = "updated";
  if (!localId) {
    const candidates = await tx
      .select({
        id: residents.id,
        name: residents.name,
        phone: residents.phone,
        email: residents.email,
      })
      .from(residents)
      .where(
        and(
          eq(residents.orgId, scope.orgId),
          eq(residents.unitId, unitId),
          unlinked(scope, "resident", residents.id),
        ),
      );
    const matches = candidates.filter(
      (r) =>
        sameText(r.name, record.name) &&
        ((r.phone !== null && phones.some((p) => p.e164 === r.phone)) ||
          (r.email !== null && record.email !== null && sameText(r.email, record.email))),
    );
    if (matches.length > 1) {
      return ambiguous(tx, scope, "resident", record.externalId, matches.length, counts);
    }
    localId = matches[0]?.id;
    action = localId ? "linked" : "created";
  }
  const extra = [
    ...new Map(additional.filter((p) => p.e164 !== primary?.e164).map((p) => [p.e164, p])).values(),
  ];
  if (localId) {
    const keep = extra.map((p) => p.e164);
    await tx
      .delete(residentPhones)
      .where(
        and(
          eq(residentPhones.residentId, localId),
          eq(residentPhones.source, "additional"),
          keep.length > 0 ? notInArray(residentPhones.e164, keep) : undefined,
        ),
      );
    await tx.update(residents).set(values).where(eq(residents.id, localId));
  } else {
    const [row] = await tx
      .insert(residents)
      .values({ orgId: scope.orgId, ...values })
      .returning({ id: residents.id });
    if (!row) throw new Error("resident insert returned no row");
    localId = row.id;
  }
  if (primary) {
    await tx
      .update(residentPhones)
      .set({ type: primary.type })
      .where(and(eq(residentPhones.residentId, localId), eq(residentPhones.source, "primary")));
  }
  if (extra.length > 0) {
    await tx
      .insert(residentPhones)
      .values(
        extra.map((p) => ({
          orgId: scope.orgId,
          residentId: localId,
          e164: p.e164,
          type: p.type,
          source: "additional" as const,
        })),
      )
      .onConflictDoUpdate({
        target: [residentPhones.residentId, residentPhones.e164],
        set: { type: sql`excluded.type` },
      });
  }
  return saveMapping(tx, scope, "resident", record.externalId, localId, hash, counts, action);
}

async function applyWorkOrder(
  tx: Tx,
  scope: ApplyScope,
  record: RecordOf<"work_order">,
  counts: ApplyCounts,
  transitions: TransitionLog[],
): Promise<void> {
  const propertyId = await liveLocalId(tx, scope, "property", record.propertyExternalId);
  const unitId = await liveLocalId(tx, scope, "unit", record.unitExternalId);
  if (!propertyId || !unitId) {
    return unmappedParent(
      tx,
      scope,
      "work_order",
      record.externalId,
      propertyId ? "unit" : "property",
      counts,
    );
  }
  const hash = contentHash({ ...record, propertyId, unitId });
  const mapping = await findMapping(tx, scope, "work_order", record.externalId);
  if (mapping && (await unchanged(tx, scope, mapping, hash, counts))) return;
  const values = {
    propertyId,
    unitId,
    status: record.status,
    priority: record.priority,
    title: record.title,
    externalRef: record.externalId,
  };
  if (mapping) {
    const [local] = await tx
      .select({ description: workOrders.description, status: workOrders.status })
      .from(workOrders)
      .where(eq(workOrders.id, mapping.localId));
    const event = eventForStatus(record.status);
    if (local) {
      const decision = transition(local.status, event);
      if (!decision.ok) throw conflict(decision.reason.message);
      values.status = decision.to as typeof values.status;
    }
    const [updated] = await tx
      .update(workOrders)
      .set({ ...values, description: record.description + localSuffix(local?.description ?? "") })
      .where(
        and(
          eq(workOrders.id, mapping.localId),
          local ? eq(workOrders.status, local.status) : undefined,
        ),
      )
      .returning();
    if (local && !updated) throw conflict("work order status changed concurrently");
    if (updated && local) {
      if (local.status !== updated.status) await enqueueWorkOrderUpdated(tx, updated, ["status"]);
      transitions.push({
        id: updated.id,
        from: local.status,
        event,
        to: updated.status,
        actor: "pms",
      });
    }
    return saveMapping(
      tx,
      scope,
      "work_order",
      record.externalId,
      mapping.localId,
      hash,
      counts,
      "updated",
    );
  }
  const [row] = await tx
    .insert(workOrders)
    .values({ orgId: scope.orgId, ...values, description: record.description })
    .returning({ id: workOrders.id });
  if (!row) throw new Error("work order insert returned no row");
  return saveMapping(tx, scope, "work_order", record.externalId, row.id, hash, counts, "created");
}

function localSuffix(description: string): string {
  const starts = LOCAL_SUFFIX_MARKERS.map((m) => description.indexOf(m)).filter((i) => i >= 0);
  return starts.length === 0 ? "" : description.slice(Math.min(...starts));
}

async function findMapping(
  tx: Tx,
  scope: ApplyScope,
  entity: MirroredEntity,
  externalId: string,
): Promise<Mapping | null> {
  const table = LOCAL_TABLES[entity];
  const [row] = await tx
    .select({
      id: externalIds.id,
      localId: externalIds.localId,
      contentHash: externalIds.contentHash,
      goneAt: externalIds.goneAt,
      exists: table.id,
    })
    .from(externalIds)
    .leftJoin(table, eq(table.id, externalIds.localId))
    .where(
      and(
        eq(externalIds.connectionId, scope.connectionId),
        eq(externalIds.entity, entity),
        eq(externalIds.externalId, externalId),
      ),
    );
  if (!row) return null;
  if (row.exists === null) {
    await tx.delete(externalIds).where(eq(externalIds.id, row.id));
    return null;
  }
  return row;
}

async function liveLocalId(
  tx: Tx,
  scope: ApplyScope,
  entity: MirroredEntity,
  externalId: string,
): Promise<string | null> {
  const mapping = await findMapping(tx, scope, entity, externalId);
  return mapping && mapping.goneAt === null ? mapping.localId : null;
}

async function unchanged(
  tx: Tx,
  scope: ApplyScope,
  mapping: Mapping,
  hash: string,
  counts: ApplyCounts,
) {
  if (mapping.contentHash !== hash || mapping.goneAt !== null) return false;
  await tx
    .update(externalIds)
    .set({ lastSeenAt: new Date(), seenPass: scope.pass })
    .where(eq(externalIds.id, mapping.id));
  counts.unchanged++;
  return true;
}

async function saveMapping(
  tx: Tx,
  scope: ApplyScope,
  entity: MirroredEntity,
  externalId: string,
  localId: string,
  hash: string,
  counts: ApplyCounts,
  action: "created" | "linked" | "updated",
): Promise<void> {
  await tx
    .insert(externalIds)
    .values({
      orgId: scope.orgId,
      connectionId: scope.connectionId,
      entity,
      externalId,
      localId,
      contentHash: hash,
      seenPass: scope.pass,
    })
    .onConflictDoUpdate({
      target: [externalIds.connectionId, externalIds.entity, externalIds.externalId],
      set: {
        localId,
        contentHash: hash,
        lastSeenAt: new Date(),
        seenPass: scope.pass,
        goneAt: null,
      },
    });
  await tx
    .update(pmsSyncIssues)
    .set({ resolvedAt: new Date() })
    .where(
      and(
        eq(pmsSyncIssues.connectionId, scope.connectionId),
        eq(pmsSyncIssues.entity, entity),
        eq(pmsSyncIssues.externalId, externalId),
        isNull(pmsSyncIssues.resolvedAt),
      ),
    );
  counts[action]++;
}

function unlinked(scope: ApplyScope, entity: PmsEntity, column: SQLiteColumn) {
  return notExists(
    sql`(select 1 from ${externalIds} where ${externalIds.connectionId} = ${scope.connectionId} and ${externalIds.entity} = ${entity} and ${externalIds.localId} = ${column})`,
  );
}

async function ambiguous(
  tx: Tx,
  scope: ApplyScope,
  entity: MirroredEntity,
  externalId: string,
  candidates: number,
  counts: ApplyCounts,
): Promise<void> {
  await recordIssue(
    tx,
    scope,
    entity,
    externalId,
    "ambiguous_match",
    `${candidates} existing records match; link one by hand`,
  );
  counts.skipped++;
}

async function unmappedParent(
  tx: Tx,
  scope: ApplyScope,
  entity: MirroredEntity,
  externalId: string,
  parent: MirroredEntity,
  counts: ApplyCounts,
): Promise<void> {
  await recordIssue(
    tx,
    scope,
    entity,
    externalId,
    "unmapped_parent",
    `its ${parent} is not mirrored`,
  );
  counts.skipped++;
}

async function recordIssue(
  tx: Tx,
  scope: ApplyScope,
  entity: MirroredEntity,
  externalId: string,
  kind: "ambiguous_match" | "gone" | "unmapped_parent",
  detail: string,
): Promise<void> {
  await tx
    .insert(pmsSyncIssues)
    .values({
      orgId: scope.orgId,
      connectionId: scope.connectionId,
      entity,
      externalId,
      kind,
      detail,
    })
    .onConflictDoNothing();
}

export function contentHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const normalize = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const sameText = (a: string, b: string) => normalize(a) === normalize(b);

/** Addresses match when their first line matches; a vendor often appends city and postal code. */
function sameAddress(local: string, remote: string): boolean {
  const first = (s: string) => normalize(s.split(",")[0] ?? "");
  return first(local).length > 0 && first(local) === first(remote);
}

function sameMirroredUnit(a: string, b: string): boolean {
  const key = (label: string) =>
    label
      .toLowerCase()
      .replace(/#/g, "")
      .trim()
      .replace(/^(?:apt|unit)(?!\p{L})\.?/u, "")
      .replace(/\s*(\p{L})\s*/gu, "$1")
      .trim()
      .replace(/\s+/g, " ");
  const left = key(a);
  return left !== "" && left === key(b);
}
