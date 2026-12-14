import { sql } from "drizzle-orm";
import type { Db, StorageDb } from "../../db/client.js";
import type { PhoneType } from "../../db/schema.js";
import type { Metrics } from "../../metrics.js";
import { normalizePhone } from "./phone.js";

export const CALLER_ID_MISSES = [
  "disabled",
  "invalid_number",
  "no_match",
  "shared",
  "other_property",
  "work_phone",
  "suppressed",
  "stale",
  "no_first_name",
  "timeout",
  "error",
] as const;
export type CallerIdMiss = (typeof CALLER_ID_MISSES)[number];

export const SESSION_MISSES = ["rejected", "not_recognized"] as const;
export const RECOGNITION_MISSES = [...CALLER_ID_MISSES, ...SESSION_MISSES] as const;
export type RecognitionMiss = (typeof RECOGNITION_MISSES)[number];

type Recognized = { tier: "recognized"; residentId: string; unitId: string; firstName: string };
export type CallerIdRecognition = { tier: "anonymous"; reason: CallerIdMiss } | Recognized;
export type CallerRecognition = { tier: "anonymous"; reason: RecognitionMiss } | Recognized;

export const RECOGNITION_DEADLINE_MS = 150;
export const MIRROR_FRESH_MS = 24 * 60 * 60_000;

const SPEAKABLE_FIRST_NAME = /^[A-Za-z][A-Za-z'’-]{0,29}$/;

export function greetingFirstName(firstName: string | null): string | null {
  const trimmed = firstName?.trim() ?? "";
  return SPEAKABLE_FIRST_NAME.test(trimmed) ? trimmed : null;
}

/** One row of the recognition query, in column order: SQLite rows come back positionally. */
type CandidateRow = [
  residentId: string,
  unitId: string,
  firstName: string | null,
  propertyId: string,
  phoneType: PhoneType,
  suppressed: number,
  mirrored: number,
  fresh: number,
];

const anonymous = (reason: CallerIdMiss): CallerIdRecognition => ({ tier: "anonymous", reason });

export async function residentIdentityStamp(
  db: StorageDb,
  orgId: string,
  residentId: string,
): Promise<string | null> {
  const rows = await db.values<[string, number]>(
    sql`select pc.id, pc.identity_generation from pms_connections pc join external_ids x on x.connection_id = pc.id and x.org_id = pc.org_id where x.org_id = ${orgId} and x.entity = 'resident' and x.local_id = ${residentId} order by pc.id`,
  );
  return rows.length === 0 ? null : JSON.stringify(rows);
}

export async function residentIdentityAvailable(
  db: StorageDb,
  orgId: string,
  residentId: string,
  unitId?: string,
  verifiedAt?: Date,
): Promise<boolean> {
  const freshSince = new Date(Date.now() - MIRROR_FRESH_MS);
  const [row] = await db.values<[number, number]>(sql`
    select count(*), coalesce(sum(case when pc.status = 'active' and pc.sync_lease_token is null and pc.last_error is null and pc.last_synced_at >= ${freshSince} and (${verifiedAt === undefined ? 1 : 0} = 1 or pc.last_synced_at < ${verifiedAt ?? new Date(0)}) then 1 else 0 end), 0) from pms_connections pc
    join external_ids x on x.connection_id = pc.id and x.org_id = pc.org_id
    where pc.org_id = ${orgId}
      and x.entity = 'resident' and x.local_id = ${residentId} and x.gone_at is null
  `);
  if (!row || (row[0] > 0 && row[1] === 0)) return false;
  if (unitId === undefined) return true;
  const [resident] = await db.values<[number]>(
    sql`select count(*) from residents where id = ${residentId} and org_id = ${orgId} and unit_id = ${unitId}`,
  );
  return resident?.[0] === 1;
}

export async function recognizeCaller(
  db: Db,
  input: { orgId: string; propertyId: string; fromNumber: string },
  metrics?: Pick<Metrics, "callerLookupSeconds">,
): Promise<CallerIdRecognition> {
  const startedAt = performance.now();
  const e164 = normalizePhone(input.fromNumber);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<CallerIdRecognition>((resolve) => {
    timer = setTimeout(() => resolve(anonymous("timeout")), RECOGNITION_DEADLINE_MS);
  });
  const freshSince = new Date(Date.now() - MIRROR_FRESH_MS);
  const lookup = (async (): Promise<CallerIdRecognition> => {
    const [mode] = await db.values<[string]>(
      sql`select caller_recognition from organizations where id = ${input.orgId}`,
    );
    if (mode?.[0] !== "greet_first_name") return anonymous("disabled");
    if (!e164) return anonymous("invalid_number");
    const rows = await db.values<CandidateRow>(sql`
      with matches as (
        select r.id as resident_id, r.unit_id, r.first_name, u.property_id, p.type,
          (p.recognition_suppressed_at is not null) as suppressed
        from resident_phones p
        join residents r on r.id = p.resident_id and r.org_id = p.org_id
        join units u on u.id = r.unit_id
        where p.org_id = ${input.orgId} and p.e164 = ${e164}
        limit 2
      ),
      mirror as (
        select x.local_id as resident_id,
          max(case when pc.status <> 'disconnected' and pc.last_synced_at >= ${freshSince}
            then 1 else 0 end) as fresh,
          count(*) as links
        from external_ids x
        join pms_connections pc on pc.id = x.connection_id
        where x.entity = 'resident' and x.org_id = ${input.orgId} and x.gone_at is null
          and x.local_id in (select resident_id from matches)
        group by x.local_id
      )
      select m.resident_id, m.unit_id, m.first_name, m.property_id, m.type, m.suppressed,
        (mirror.links is not null) as mirrored, coalesce(mirror.fresh, 0) as fresh
      from matches m
      left join mirror on mirror.resident_id = m.resident_id`);
    const [match] = rows;
    if (!match) return anonymous("no_match");
    const [residentId, unitId, firstName, propertyId, phoneType, suppressed, mirrored, fresh] =
      match;
    if (!residentId || !unitId) return anonymous("no_match");
    if (rows.length > 1) return anonymous("shared");
    if (propertyId !== input.propertyId) return anonymous("other_property");
    if (phoneType === "work") return anonymous("work_phone");
    if (suppressed) return anonymous("suppressed");
    if (mirrored && !fresh) return anonymous("stale");
    const greetingName = greetingFirstName(firstName);
    if (!greetingName) return anonymous("no_first_name");
    return { tier: "recognized", residentId, unitId, firstName: greetingName };
  })().catch(() => anonymous("error"));
  const recognition = await Promise.race([lookup, deadline]);
  clearTimeout(timer);
  metrics?.callerLookupSeconds.record((performance.now() - startedAt) / 1000);
  return recognition;
}
