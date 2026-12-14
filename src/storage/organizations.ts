import { eq } from "drizzle-orm";
import { apiKeys, organizations } from "../db/schema.js";
import { generateApiKey } from "../http/auth.js";
import type { Organization, StorageDb } from "./types.js";

export async function createOrganization(
  db: StorageDb,
  name: string,
): Promise<{ org: Organization; apiKey: string }> {
  const [org] = await db.insert(organizations).values({ name }).returning();
  if (!org) throw new Error("insert returned no row");
  const key = generateApiKey();
  await db.insert(apiKeys).values({
    orgId: org.id,
    name: "default",
    prefix: key.prefix,
    keyHash: key.keyHash,
    scopes: ["read", "write", "admin"],
  });
  return { org, apiKey: key.key };
}

export type UpdateOrganizationInput = {
  [K in "name" | "callerRecognition" | "recordingDisclosureEnabled" | "recordingDisclosureText"]?:
    | Organization[K]
    | undefined;
};

export async function getOrganization(db: StorageDb, orgId: string): Promise<Organization | null> {
  const [row] = await db.select().from(organizations).where(eq(organizations.id, orgId));
  return row ?? null;
}

export async function updateOrganization(
  db: StorageDb,
  orgId: string,
  patch: UpdateOrganizationInput,
): Promise<Organization | null> {
  const [row] = await db
    .update(organizations)
    .set(patch)
    .where(eq(organizations.id, orgId))
    .returning();
  return row ?? null;
}
