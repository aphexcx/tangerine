import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { properties } from "../db/schema.js";
import {
  type LineSnapshot,
  resolveLineSnapshot,
  validateSessionSnapshot,
} from "../lines/config.js";
import { listSelectableCollectionIds } from "../storage/documents.js";
import type { RetellBinding } from "./service.js";

export type BindingLine =
  | { state: "maintenance"; snapshot: LineSnapshot }
  | { state: "loaded"; snapshot: LineSnapshot; unavailableCollectionIds?: string[] }
  | { state: "invalid" | "validation_unavailable"; snapshot: null };

export async function bindingLine(db: Db, binding: RetellBinding): Promise<BindingLine> {
  if (!Object.hasOwn(binding, "line")) {
    return { state: "maintenance", snapshot: resolveLineSnapshot(undefined, binding.propertyId) };
  }
  let snapshot: LineSnapshot;
  try {
    snapshot = validateSessionSnapshot(
      JSON.stringify({ kind: "configured", revision: binding.line }),
      binding.propertyId,
    );
  } catch {
    return { state: "invalid", snapshot: null };
  }
  let allowed: Set<string>;
  try {
    const property = await db.query.properties.findFirst({
      where: eq(properties.id, binding.propertyId),
    });
    if (!property) return { state: "invalid", snapshot: null };
    allowed = await listSelectableCollectionIds(db, property.orgId, property.id);
  } catch {
    return { state: "validation_unavailable", snapshot: null };
  }
  const unavailable = new Set<string>();
  const workflows = snapshot.revision.workflows.map((workflow) => ({
    ...workflow,
    collectionIds: workflow.collectionIds.filter((id) => {
      if (allowed.has(id)) return true;
      unavailable.add(id);
      return false;
    }),
  }));
  return {
    state: "loaded",
    snapshot: { ...snapshot, revision: { ...snapshot.revision, workflows } },
    ...(unavailable.size ? { unavailableCollectionIds: [...unavailable] } : {}),
  };
}
