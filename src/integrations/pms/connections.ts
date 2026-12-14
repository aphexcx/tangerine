import { randomUUID } from "node:crypto";
import { and, desc, eq, getTableColumns, ne, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { isUniqueViolation } from "../../db/errors.js";
import { type PmsConnection, pmsConnections, pmsCredentials } from "../../db/schema.js";
import type { Logger } from "../../logger.js";
import { type CredentialKeyring, openCredential, sealCredential } from "./credentials.js";
import type { ConnectorRegistry } from "./sync.js";
import { ConnectorError, type PmsConnector } from "./types.js";

export type ConnectionDeps = {
  db: Db;
  log: Logger;
  registry: ConnectorRegistry;
  keyring: CredentialKeyring;
  fetchImpl?: typeof fetch;
};

export type ConnectionView = PmsConnection & { credentialHint: string | null };

export type ConnectionErrorCode =
  | "invalid"
  | "credential_rejected"
  | "vendor_unavailable"
  | "conflict"
  | "not_found"
  | "not_configured";

export class ConnectionError extends Error {
  constructor(
    readonly code: ConnectionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ConnectionError";
  }
}

const VERIFY_TIMEOUT_MS = 15_000;

export async function connect(
  deps: ConnectionDeps,
  orgId: string,
  input: { kind: string; accountRef: string; credential: unknown },
): Promise<ConnectionView> {
  const connector = connectorFor(deps.registry, input.kind);
  const accountRef = parseAccountRef(connector, input.accountRef);
  const credential = parseCredential(connector, input.credential);
  requireSealingKey(deps.keyring);
  await verify(deps, connector, accountRef, credential);
  const connectionId = randomUUID();
  const sealed = sealCredential(deps.keyring, { orgId, connectionId }, credential);
  try {
    await deps.db.transaction(async (tx) => {
      await tx
        .insert(pmsConnections)
        .values({ id: connectionId, orgId, kind: connector.kind, accountRef });
      await tx.insert(pmsCredentials).values({
        orgId,
        connectionId,
        ...sealed,
        hint: connector.credentialHint(credential),
      });
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new ConnectionError(
        "conflict",
        "the organization already has a live PMS connection; disconnect it first",
      );
    }
    throw err;
  }
  deps.log.info({ orgId, connectionId, kind: connector.kind }, "pms connection created");
  return getConnection(deps.db, orgId, connectionId);
}

export async function listConnections(db: Db, orgId: string): Promise<ConnectionView[]> {
  return db
    .select({ ...getTableColumns(pmsConnections), credentialHint: pmsCredentials.hint })
    .from(pmsConnections)
    .leftJoin(pmsCredentials, eq(pmsCredentials.connectionId, pmsConnections.id))
    .where(eq(pmsConnections.orgId, orgId))
    .orderBy(desc(pmsConnections.createdAt), desc(pmsConnections.id));
}

export async function currentConnection(db: Db, orgId: string) {
  const [row] = await db
    .select({
      id: pmsConnections.id,
      kind: pmsConnections.kind,
      status: pmsConnections.status,
      lastSyncedAt: pmsConnections.lastSyncedAt,
      lastError: pmsConnections.lastError,
    })
    .from(pmsConnections)
    .where(and(eq(pmsConnections.orgId, orgId), ne(pmsConnections.status, "disconnected")))
    .limit(1);
  return row ?? null;
}

export async function getConnection(
  db: Db,
  orgId: string,
  connectionId: string,
): Promise<ConnectionView> {
  const [row] = await db
    .select({ ...getTableColumns(pmsConnections), credentialHint: pmsCredentials.hint })
    .from(pmsConnections)
    .leftJoin(pmsCredentials, eq(pmsCredentials.connectionId, pmsConnections.id))
    .where(and(eq(pmsConnections.id, connectionId), eq(pmsConnections.orgId, orgId)));
  if (!row) throw new ConnectionError("not_found", "PMS connection not found");
  return row;
}

export async function liveConnectionId(db: Db, orgId: string): Promise<string> {
  const [row] = await db
    .select({ id: pmsConnections.id })
    .from(pmsConnections)
    .where(and(eq(pmsConnections.orgId, orgId), ne(pmsConnections.status, "disconnected")));
  if (!row) throw new ConnectionError("not_found", "the organization has no live PMS connection");
  return row.id;
}

export async function refresh(
  db: Db,
  orgId: string,
  connectionId: string,
  opts: { full: boolean },
): Promise<ConnectionView> {
  const [row] = await db
    .update(pmsConnections)
    .set({ syncNextAt: new Date(), ...(opts.full ? { syncFullRequested: true } : {}) })
    .where(
      and(
        eq(pmsConnections.id, connectionId),
        eq(pmsConnections.orgId, orgId),
        eq(pmsConnections.status, "active"),
      ),
    )
    .returning({ id: pmsConnections.id });
  if (!row) {
    const current = await getConnection(db, orgId, connectionId);
    throw new ConnectionError(
      "conflict",
      current.status === "auth_failed"
        ? "the vendor rejected the credential; rotate it before refreshing"
        : `a ${current.status} connection cannot be refreshed`,
    );
  }
  return getConnection(db, orgId, connectionId);
}

export async function rotateCredential(
  deps: ConnectionDeps,
  orgId: string,
  connectionId: string,
  input: unknown,
): Promise<ConnectionView> {
  const current = await getConnection(deps.db, orgId, connectionId);
  if (current.status === "disconnected") {
    throw new ConnectionError("conflict", "a disconnected connection has no credential to rotate");
  }
  const connector = connectorFor(deps.registry, current.kind);
  const credential = parseCredential(connector, input);
  requireSealingKey(deps.keyring);
  await verify(deps, connector, current.accountRef, credential);
  const sealed = sealCredential(deps.keyring, { orgId, connectionId }, credential);
  await deps.db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ status: pmsConnections.status })
      .from(pmsConnections)
      .where(and(eq(pmsConnections.id, connectionId), eq(pmsConnections.orgId, orgId)));
    if (!locked) throw new ConnectionError("not_found", "PMS connection not found");
    if (locked.status === "disconnected") {
      throw new ConnectionError(
        "conflict",
        "a disconnected connection has no credential to rotate",
      );
    }
    await tx.delete(pmsCredentials).where(eq(pmsCredentials.connectionId, connectionId));
    await tx
      .insert(pmsCredentials)
      .values({ orgId, connectionId, ...sealed, hint: connector.credentialHint(credential) });
    await tx
      .update(pmsConnections)
      .set({
        status: "active",
        syncNextAt: new Date(),
        syncAttempts: 0,
        lastError: null,
        identityGeneration: sql`${pmsConnections.identityGeneration} + 1`,
      })
      .where(and(eq(pmsConnections.id, connectionId), eq(pmsConnections.orgId, orgId)));
  });
  deps.log.info({ orgId, connectionId, kind: current.kind }, "pms credential rotated");
  return getConnection(deps.db, orgId, connectionId);
}

export async function disconnect(db: Db, orgId: string, connectionId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ id: pmsConnections.id })
      .from(pmsConnections)
      .where(and(eq(pmsConnections.id, connectionId), eq(pmsConnections.orgId, orgId)));
    if (!locked) throw new ConnectionError("not_found", "PMS connection not found");
    await tx.delete(pmsCredentials).where(eq(pmsCredentials.connectionId, connectionId));
    await tx
      .update(pmsConnections)
      .set({
        status: "disconnected",
        syncLeaseUntil: null,
        syncLeaseToken: null,
        identityGeneration: sql`${pmsConnections.identityGeneration} + 1`,
      })
      .where(and(eq(pmsConnections.id, connectionId), eq(pmsConnections.orgId, orgId)));
  });
}

export async function resealCredentials(db: Db, keyring: CredentialKeyring): Promise<number> {
  const active = requireSealingKey(keyring);
  const stale = await db.select().from(pmsCredentials).where(ne(pmsCredentials.keyId, active.id));
  for (const row of stale) {
    const ctx = { orgId: row.orgId, connectionId: row.connectionId };
    const sealed = sealCredential(keyring, ctx, openCredential(keyring, ctx, row));
    await db
      .update(pmsCredentials)
      .set(sealed)
      .where(and(eq(pmsCredentials.id, row.id), eq(pmsCredentials.keyId, row.keyId)));
  }
  return stale.length;
}

function connectorFor(registry: ConnectorRegistry, kind: string): PmsConnector {
  const connector = registry.get(kind);
  if (!connector) {
    throw new ConnectionError(
      "invalid",
      `kind must be one of: ${[...registry.keys()].join(", ") || "(none registered)"}`,
    );
  }
  return connector;
}

function parseAccountRef(connector: PmsConnector, input: string): string {
  try {
    return connector.parseAccountRef(input);
  } catch {
    throw new ConnectionError("invalid", `accountRef is not a valid ${connector.kind} account`);
  }
}

function parseCredential(connector: PmsConnector, input: unknown): unknown {
  try {
    return connector.parseCredential(input);
  } catch {
    throw new ConnectionError(
      "invalid",
      `credentials do not match the ${connector.kind} credential shape`,
    );
  }
}

function requireSealingKey(keyring: CredentialKeyring): NonNullable<CredentialKeyring["active"]> {
  if (!keyring.active) {
    throw new ConnectionError("not_configured", "PMS_CREDENTIAL_KEYS is not set on this server");
  }
  return keyring.active;
}

async function verify(
  deps: ConnectionDeps,
  connector: PmsConnector,
  accountRef: string,
  credential: unknown,
): Promise<void> {
  try {
    await connector.verify({
      accountRef,
      credential,
      log: deps.log.child({ kind: connector.kind }),
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
  } catch (err) {
    const reason = err instanceof ConnectorError ? err.kind : "error";
    deps.log.warn(
      { kind: connector.kind, accountRef, reason },
      "pms credential verification failed",
    );
    if (reason === "auth") {
      throw new ConnectionError("credential_rejected", `${connector.kind} rejected the credential`);
    }
    if (reason === "not_found") {
      throw new ConnectionError("invalid", `${connector.kind} has no account ${accountRef}`);
    }
    throw new ConnectionError(
      "vendor_unavailable",
      `could not verify the credential with ${connector.kind} (${reason}); try again later`,
    );
  }
}
