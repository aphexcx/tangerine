import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { organizations } from "../db/schema.js";

export async function recordingDisclosure(db: Db, orgId: string): Promise<string | null> {
  const org = await db.query.organizations.findFirst({ where: eq(organizations.id, orgId) });
  if (!org) throw new Error("Call organization is unavailable");
  if (!org.recordingDisclosureEnabled) return null;
  return org.recordingDisclosureText?.trim() || "This call may be recorded.";
}

export function withDisclosure(greeting: string, disclosure: string | null): string {
  return disclosure ? `${disclosure} ${greeting}` : greeting;
}
