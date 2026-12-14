import { createDecipheriv, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  openCredential,
  parseCredentialKeys,
  sealCredential,
} from "../../src/integrations/pms/credentials.js";

const newKey = () => randomBytes(32).toString("base64");
const SECRET = "sk_synthetic_sealed_value_0042";
const ROW = { orgId: "org-a", connectionId: "conn-a" };

function openError(open: () => unknown): string {
  try {
    open();
  } catch (err) {
    return (err as Error).message;
  }
  return "opened";
}

describe("PMS credential sealing", () => {
  it("opens a sealed value only for the organization and connection it was sealed for", () => {
    const keyring = parseCredentialKeys(`k1:${newKey()}`);
    const sealed = sealCredential(keyring, ROW, { secret: SECRET });
    expect(openCredential(keyring, ROW, sealed)).toEqual({ secret: SECRET });
    expect(
      openError(() => openCredential(keyring, { ...ROW, connectionId: "conn-b" }, sealed)),
    ).toBe("credential could not be opened");
    expect(openError(() => openCredential(keyring, { ...ROW, orgId: "org-b" }, sealed))).toBe(
      "credential could not be opened",
    );
  });

  it("refuses a tampered value, an unknown key or a wrong key without quoting the key or the value", () => {
    const material = newKey();
    const keyring = parseCredentialKeys(`k1:${material}`);
    const sealed = sealCredential(keyring, ROW, { secret: SECRET });
    const tampered = Buffer.from(sealed.sealed, "base64");
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    const messages = [
      openError(() =>
        openCredential(keyring, ROW, { ...sealed, sealed: tampered.toString("base64") }),
      ),
      openError(() => openCredential(parseCredentialKeys(`k2:${newKey()}`), ROW, sealed)),
      openError(() => openCredential(parseCredentialKeys(`k1:${newKey()}`), ROW, sealed)),
    ];
    expect(messages).toEqual([
      "credential could not be opened",
      "credential key k1 is not in PMS_CREDENTIAL_KEYS",
      "credential could not be opened",
    ]);
  });

  it("seals with the first key and still opens a value sealed under a later one", () => {
    const later = newKey();
    const old = sealCredential(parseCredentialKeys(`old:${later}`), ROW, { secret: SECRET });
    const keyring = parseCredentialKeys(`new:${newKey()},old:${later}`);
    expect(sealCredential(keyring, ROW, { secret: SECRET }).keyId).toBe("new");
    expect(openCredential(keyring, ROW, old)).toEqual({ secret: SECRET });
  });
});

const key = randomBytes(32);
const keyring = parseCredentialKeys(`k1:${key.toString("base64")}`);
const ctx = { orgId: "org-a", connectionId: "conn-a" };
const credential = { accessKey: "AK_TEST_1234", secret: "synthetic-secret" };

describe("sealed PMS credentials", () => {
  it("are base64 of a 12-byte IV, the AES-256-GCM ciphertext and its 16-byte tag", () => {
    const { keyId, sealed } = sealCredential(keyring, ctx, credential);
    expect(keyId).toBe("k1");
    const raw = Buffer.from(sealed, "base64");
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from("org-a:conn-a", "utf8"));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    const plain = Buffer.concat([
      decipher.update(raw.subarray(12, raw.length - 16)),
      decipher.final(),
    ]).toString("utf8");
    expect(JSON.parse(plain)).toEqual(credential);
    expect(openCredential(keyring, ctx, { keyId, sealed })).toEqual(credential);
  });

  it("refuse a tampered value and a value moved to another connection", () => {
    const row = sealCredential(keyring, ctx, credential);
    const raw = Buffer.from(row.sealed, "base64");
    raw[14] = (raw[14] ?? 0) ^ 1;
    const tampered = { keyId: row.keyId, sealed: raw.toString("base64") };
    expect(() => openCredential(keyring, ctx, tampered)).toThrow("credential could not be opened");
    expect(() => openCredential(keyring, { ...ctx, connectionId: "conn-b" }, row)).toThrow(
      "credential could not be opened",
    );
  });
});
