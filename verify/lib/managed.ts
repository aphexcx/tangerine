import { createHash, createHmac, randomBytes } from "node:crypto";
import type { Harness } from "./cell.js";

export const MANAGED_PORT = 3001;

export const managedWriteSecret = (controlToken: string) =>
  createHash("sha256").update(`managed-write:${controlToken}`).digest("base64url");

export function managedListenerHost(harness: Harness): string {
  if (!harness.managedNetwork) throw new Error("this run did not create the managed network");
  return harness.managedNetwork.host;
}

export function managedWriteAssertion(
  controlToken: string,
  claims: {
    nowSeconds: number;
    orgId: string;
    method: string;
    path: string;
    body: string;
    idempotencyKey?: string;
  },
): string {
  const payload = Buffer.from(
    JSON.stringify({
      iat: claims.nowSeconds,
      exp: claims.nowSeconds + 30,
      jti: randomBytes(24).toString("base64url"),
      tenantId: "tenant-verify",
      orgId: claims.orgId,
      userId: "user-verify",
      method: claims.method,
      path: claims.path,
      bodySha256: createHash("sha256").update(claims.body).digest("hex"),
      idempotencyKey: claims.idempotencyKey ?? null,
    }),
  ).toString("base64url");
  const key = Buffer.from(managedWriteSecret(controlToken), "base64url");
  return `v1.${payload}.${createHmac("sha256", key).update(`v1.${payload}`).digest("base64url")}`;
}
