import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { generateApiKey, hashApiKey } from "../http/auth.js";

type Input = { orgId: string; operationId: string; generation: number; receiptDir: string };
type Receipt = Input & { keyId: string; keyHash: string; apiKey: string; scopes: string[] };
type Row = {
  org_id: string;
  generation: number;
  scopes: string;
  key_id: string | null;
  key_hash: string | null;
  receipt_dir: string;
  cleaned: number;
};
type Fault = (point: string) => void;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const scopes = ["read", "write"];

function validate(input: Input): void {
  if (
    !uuid.test(input.orgId) ||
    !uuid.test(input.operationId) ||
    !Number.isSafeInteger(input.generation) ||
    input.generation < 1 ||
    !isAbsolute(input.receiptDir) ||
    resolve(input.receiptDir) !== input.receiptDir
  )
    throw new Error("invalid issuance input");
}

function directory(path: string): number {
  let component = path;
  while (true) {
    const stat = lstatSync(component);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (stat.mode & 0o022) !== 0 ||
      (stat.uid !== 0 && stat.uid !== process.getuid?.())
    )
      throw new Error("unsafe receipt directory");
    if (component === path && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))
      throw new Error("unsafe receipt directory");
    const parent = dirname(component);
    if (parent === component) break;
    component = parent;
  }
  return openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("PRAGMA synchronous = FULL; PRAGMA busy_timeout = 60000; BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function fence(db: DatabaseSync, orgId: string, generation: number): void {
  const row = db
    .prepare("SELECT generation FROM service_generations WHERE org_id = ?")
    .get(orgId) as { generation: number } | undefined;
  if (!row || row.generation !== generation) throw new Error("generation not installed");
}

export function installGeneration(
  db: DatabaseSync,
  orgId: string,
  generation: number,
  fault: Fault = () => {},
): void {
  if (!uuid.test(orgId) || !Number.isSafeInteger(generation) || generation < 1)
    throw new Error("invalid generation");
  transaction(db, () => {
    const row = db
      .prepare("SELECT generation FROM service_generations WHERE org_id = ?")
      .get(orgId) as { generation: number } | undefined;
    if (row && generation < row.generation) throw new Error("stale generation");
    db.prepare(
      "INSERT INTO service_generations (org_id, generation) VALUES (?, ?) ON CONFLICT(org_id) DO UPDATE SET generation = excluded.generation",
    ).run(orgId, generation);
    fault("before-commit");
  });
}

export function issueServiceKey(
  db: DatabaseSync,
  input: Input,
  fault: Fault = () => {},
): { keyId: string; keyHash: string } {
  validate(input);
  const dir = directory(input.receiptDir);
  const path = `/proc/self/fd/${dir}/${input.operationId}.json`;
  try {
    const result = transaction(db, () => {
      fence(db, input.orgId, input.generation);
      const existing = db
        .prepare("SELECT * FROM service_issuances WHERE operation_id = ?")
        .get(input.operationId) as Row | undefined;
      if (
        existing &&
        (existing.org_id !== input.orgId ||
          existing.generation !== input.generation ||
          existing.receipt_dir !== input.receiptDir ||
          existing.scopes !== JSON.stringify(scopes) ||
          existing.cleaned)
      )
        throw new Error("issuance conflict");
      const temporary = `/proc/self/fd/${dir}/.${input.operationId}.tmp`;
      try {
        unlinkSync(temporary);
        fsyncSync(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      let receipt: Receipt;
      try {
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = fstatSync(fd);
          if (
            !stat.isFile() ||
            stat.uid !== process.getuid?.() ||
            (stat.mode & 0o077) !== 0 ||
            stat.nlink !== 1 ||
            stat.size > 4096
          )
            throw new Error("unsafe receipt");
          receipt = JSON.parse(readFileSync(fd, "utf8")) as Receipt;
          fsyncSync(fd);
          fsyncSync(dir);
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (existing) throw new Error("receipt missing");
        const key = generateApiKey();
        receipt = { ...input, keyId: randomUUID(), keyHash: key.keyHash, apiKey: key.key, scopes };
        const fd = openSync(
          temporary,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        );
        try {
          writeFileSync(fd, JSON.stringify(receipt));
          fsyncSync(fd);
          fault("temporary-durable");
        } finally {
          closeSync(fd);
        }
        linkSync(temporary, path);
        fault("receipt-linked");
        unlinkSync(temporary);
        fsyncSync(dir);
        fault("receipt-durable");
      }
      if (
        receipt.orgId !== input.orgId ||
        receipt.operationId !== input.operationId ||
        receipt.generation !== input.generation ||
        receipt.receiptDir !== input.receiptDir ||
        !uuid.test(receipt.keyId) ||
        JSON.stringify(receipt.scopes) !== JSON.stringify(scopes) ||
        hashApiKey(receipt.apiKey) !== receipt.keyHash ||
        (existing && (existing.key_id !== receipt.keyId || existing.key_hash !== receipt.keyHash))
      )
        throw new Error("receipt mismatch");
      if (existing) {
        const key = db
          .prepare("SELECT org_id, key_hash, scopes, revoked_at FROM api_keys WHERE id = ?")
          .get(receipt.keyId) as
          | { org_id: string; key_hash: string; scopes: string; revoked_at: number | null }
          | undefined;
        if (
          !key ||
          key.org_id !== input.orgId ||
          key.key_hash !== receipt.keyHash ||
          key.scopes !== JSON.stringify(scopes) ||
          key.revoked_at !== null
        )
          throw new Error("issued key unavailable");
      }
      if (!existing) {
        db.prepare(
          "INSERT INTO api_keys (id, org_id, name, prefix, key_hash, scopes) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(
          receipt.keyId,
          input.orgId,
          "managed-service",
          receipt.apiKey.slice(0, 12),
          receipt.keyHash,
          JSON.stringify(scopes),
        );
        db.prepare(
          "INSERT INTO service_issuances (operation_id, org_id, generation, scopes, key_id, key_hash, receipt_dir) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run(
          input.operationId,
          input.orgId,
          input.generation,
          JSON.stringify(scopes),
          receipt.keyId,
          receipt.keyHash,
          input.receiptDir,
        );
      }
      fault("before-commit");
      return { keyId: receipt.keyId, keyHash: receipt.keyHash };
    });
    fault("after-commit");
    return result;
  } finally {
    closeSync(dir);
  }
}

export function cleanupServiceReceipt(
  db: DatabaseSync,
  input: Input,
  confirmedHash: string,
  fault: Fault = () => {},
): void {
  validate(input);
  if (!/^[0-9a-f]{64}$/.test(confirmedHash)) throw new Error("invalid confirmation hash");
  const dir = directory(input.receiptDir);
  try {
    transaction(db, () => {
      fence(db, input.orgId, input.generation);
      const row = db
        .prepare("SELECT * FROM service_issuances WHERE operation_id = ?")
        .get(input.operationId) as Row | undefined;
      if (
        !row ||
        row.org_id !== input.orgId ||
        row.receipt_dir !== input.receiptDir ||
        row.key_hash !== confirmedHash
      )
        throw new Error("issuance conflict");
      db.prepare("UPDATE service_issuances SET cleaned = 1 WHERE operation_id = ?").run(
        input.operationId,
      );
    });
    fault("after-tombstone");
    try {
      unlinkSync(`/proc/self/fd/${dir}/${input.operationId}.json`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    try {
      unlinkSync(`/proc/self/fd/${dir}/.${input.operationId}.tmp`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

export function revokeServiceKey(
  db: DatabaseSync,
  orgId: string,
  generation: number,
  keyId: string,
  fault: Fault = () => {},
): void {
  if (!uuid.test(orgId) || !uuid.test(keyId) || !Number.isSafeInteger(generation) || generation < 1)
    throw new Error("invalid revocation input");
  transaction(db, () => {
    fence(db, orgId, generation);
    const row = db
      .prepare("SELECT key_id FROM service_issuances WHERE org_id = ? AND key_id = ?")
      .get(orgId, keyId);
    if (!row) throw new Error("service key not found");
    db.prepare(
      "UPDATE api_keys SET revoked_at = coalesce(revoked_at, ?) WHERE org_id = ? AND id = ?",
    ).run(Date.now(), orgId, keyId);
    fault("before-commit");
  });
}

export function abandonServiceReceipt(db: DatabaseSync, input: Input): void {
  validate(input);
  const dir = directory(input.receiptDir);
  try {
    transaction(db, () => {
      fence(db, input.orgId, input.generation);
      const row = db
        .prepare("SELECT * FROM service_issuances WHERE operation_id = ?")
        .get(input.operationId) as Row | undefined;
      if (
        row &&
        (row.org_id !== input.orgId ||
          row.receipt_dir !== input.receiptDir ||
          row.key_id !== null ||
          !row.cleaned)
      )
        throw new Error("operation already issued");
      if (!row)
        db.prepare(
          "INSERT INTO service_issuances (operation_id, org_id, generation, scopes, key_id, key_hash, receipt_dir, cleaned) VALUES (?, ?, ?, ?, NULL, NULL, ?, 1)",
        ).run(
          input.operationId,
          input.orgId,
          input.generation,
          JSON.stringify(scopes),
          input.receiptDir,
        );
    });
    for (const name of [`${input.operationId}.json`, `.${input.operationId}.tmp`]) {
      try {
        unlinkSync(`/proc/self/fd/${dir}/${name}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}
