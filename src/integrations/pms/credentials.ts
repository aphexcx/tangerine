import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export type CredentialKeyring = {
  active: { id: string; key: Buffer } | null;
  keys: Map<string, Buffer>;
};

const IV_BYTES = 12;
const TAG_BYTES = 16;

export function parseCredentialKeys(value: string): CredentialKeyring {
  const keys = new Map<string, Buffer>();
  let active: CredentialKeyring["active"] = null;
  if (!value.trim()) return { active, keys };
  for (const rawEntry of value.split(",")) {
    const entry = rawEntry.trim();
    const separator = entry.indexOf(":");
    const id = entry.slice(0, separator);
    const encoded = entry.slice(separator + 1);
    const unpadded = encoded.endsWith("=") ? encoded.slice(0, -1) : encoded;
    const key = unpadded.length === 43 ? Buffer.from(unpadded, "base64") : null;
    if (
      separator <= 0 ||
      !/^[A-Za-z0-9_-]{1,32}$/.test(id) ||
      !key ||
      key.length !== 32 ||
      (unpadded !== key.toString("base64").slice(0, -1) &&
        unpadded !== key.toString("base64url")) ||
      keys.has(id)
    ) {
      throw new Error(
        "PMS_CREDENTIAL_KEYS must be comma-separated id:base64 pairs of 32-byte keys",
      );
    }
    keys.set(id, key);
    active ??= { id, key };
  }
  return { active, keys };
}

export type SealContext = { orgId: string; connectionId: string };

const aad = (ctx: SealContext) => Buffer.from(`${ctx.orgId}:${ctx.connectionId}`, "utf8");

export function sealCredential(
  keyring: CredentialKeyring,
  ctx: SealContext,
  credential: unknown,
): { keyId: string; sealed: string } {
  if (!keyring.active) throw new Error("PMS_CREDENTIAL_KEYS is not set");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", keyring.active.key, iv);
  cipher.setAAD(aad(ctx));
  const body = Buffer.concat([cipher.update(JSON.stringify(credential), "utf8"), cipher.final()]);
  return {
    keyId: keyring.active.id,
    sealed: Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64"),
  };
}

export function openCredential(
  keyring: CredentialKeyring,
  ctx: SealContext,
  row: { keyId: string; sealed: string },
): unknown {
  const key = keyring.keys.get(row.keyId);
  if (!key) throw new Error(`credential key ${row.keyId} is not in PMS_CREDENTIAL_KEYS`);
  const raw = Buffer.from(row.sealed, "base64");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV_BYTES));
    decipher.setAAD(aad(ctx));
    decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
    const body = Buffer.concat([
      decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)),
      decipher.final(),
    ]);
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new Error("credential could not be opened");
  }
}
