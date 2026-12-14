import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { externalIds, pmsConnections, pmsCredentials, residents } from "../../db/schema.js";
import type { Logger } from "../../logger.js";
import { type CredentialKeyring, openCredential } from "./credentials.js";
import type { ConnectorRegistry } from "./sync.js";
import { ConnectorError } from "./types.js";

export async function verifyLiveResident(
  deps: {
    db: Db;
    keyring: CredentialKeyring;
    registry: ConnectorRegistry;
    log: Logger;
    fetchImpl?: typeof fetch;
  },
  input: { orgId: string; residentId: string; unitId: string },
): Promise<boolean> {
  try {
    const rows = await deps.db
      .select({ connection: pmsConnections, residentExternalId: externalIds.externalId })
      .from(externalIds)
      .innerJoin(pmsConnections, eq(pmsConnections.id, externalIds.connectionId))
      .where(
        and(
          eq(externalIds.orgId, input.orgId),
          eq(externalIds.entity, "resident"),
          eq(externalIds.localId, input.residentId),
          isNull(externalIds.goneAt),
        ),
      );
    if (rows.length === 0) return false;
    const [resident] = await deps.db
      .select({ name: residents.name })
      .from(residents)
      .where(
        and(
          eq(residents.id, input.residentId),
          eq(residents.orgId, input.orgId),
          eq(residents.unitId, input.unitId),
        ),
      );
    if (!resident) return false;
    const signal = AbortSignal.timeout(3_000);
    for (const row of rows) {
      if (signal.aborted) return false;
      if (
        row.connection.orgId !== input.orgId ||
        row.connection.status !== "active" ||
        row.connection.syncLeaseToken ||
        row.connection.lastError
      )
        return false;
      const connector = deps.registry.get(row.connection.kind);
      if (!connector?.verifyResident) return false;
      const [unit] = await deps.db
        .select({ externalId: externalIds.externalId })
        .from(externalIds)
        .where(
          and(
            eq(externalIds.orgId, input.orgId),
            eq(externalIds.connectionId, row.connection.id),
            eq(externalIds.entity, "unit"),
            eq(externalIds.localId, input.unitId),
            isNull(externalIds.goneAt),
          ),
        );
      const [credential] = await deps.db
        .select()
        .from(pmsCredentials)
        .where(
          and(
            eq(pmsCredentials.orgId, input.orgId),
            eq(pmsCredentials.connectionId, row.connection.id),
          ),
        );
      if (!unit || !credential) return false;
      const parsed = connector.parseCredential(
        openCredential(
          deps.keyring,
          { orgId: input.orgId, connectionId: row.connection.id },
          credential,
        ),
      );
      if (signal.aborted) return false;
      const matched = await Promise.race([
        connector.verifyResident(
          {
            accountRef: row.connection.accountRef,
            credential: parsed,
            log: deps.log,
            signal,
            ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          },
          {
            residentExternalId: row.residentExternalId,
            unitExternalId: unit.externalId,
            name: resident.name,
          },
        ),
        new Promise<false>((resolve) =>
          signal.addEventListener("abort", () => resolve(false), { once: true }),
        ),
      ]);
      if (!matched || signal.aborted) return false;
    }
    return true;
  } catch (err) {
    if (err instanceof ConnectorError && err.kind === "auth")
      deps.log.warn({ error: err.message }, "pms live authorization failed");
    return false;
  }
}
