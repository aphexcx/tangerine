import type { RecordOf } from "../../types.js";
import { RENTVINE_TIME, type WireWorkOrder } from "./wire.js";

/**
 * How far before the stored cursor an incremental request starts. Rentvine timestamps carry no
 * offset and the API names no zone, so the connector never converts them: the cursor is the
 * largest `dateTimeModified` Rentvine itself returned, sent back in the same format. The overlap
 * covers what that cannot rule out: a filter evaluated in a different zone than the timestamps
 * are rendered in (any UTC offset fits in a day), and rows committed late with an earlier
 * timestamp. Records inside the overlap are delivered again, which costs nothing because apply
 * skips a record whose content hash is unchanged.
 */
export const CURSOR_OVERLAP_MS = 24 * 60 * 60 * 1000;

export function overlapStart(modifiedSince: string): string | null {
  if (!RENTVINE_TIME.test(modifiedSince)) return null;
  const ms = Date.parse(`${modifiedSince.replace(" ", "T")}Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms - CURSOR_OVERLAP_MS).toISOString().slice(0, 19).replace("T", " ");
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  ndash: "–",
  mdash: "\u2014",
  hellip: "…",
};

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<br\s*\/?>|<\/(?:p|div|li|h[1-6]|tr|blockquote)\s*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#\d+|#x[\da-f]+|[a-z]+);/gi, (match, name: string) => {
      const lower = name.toLowerCase();
      if (!lower.startsWith("#")) return ENTITIES[lower] ?? match;
      const code = lower.startsWith("#x")
        ? Number.parseInt(lower.slice(2), 16)
        : Number(lower.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line !== "")
    .join("\n");
}

const TITLE_MAX = 120;

/** Primary work order statuses that are still open: Pending, Open and On Hold. */
export const OPEN_WORK_ORDER = new Set(["1", "2", "4"]);

/**
 * An open order as a canonical record, or null when it must not be mirrored. The status is checked
 * here as well as in the list query, so a vendor that ignores the filter cannot mirror a closed
 * order as open. Only orders the manager shared with the tenant and did not mark internal are read to a caller, and an order
 * without a unit would be visible to every verified resident of the property, so it is skipped.
 * Priority: Create Work Order documents `priorityID` 1 to 3 (Low, Medium, High) while Update Work
 * Order documents 4 as Emergency. The conflict is unverified, so 4 maps to emergency when it
 * appears, 3 to urgent, and anything else to routine.
 */
export function workOrderRecord(order: WireWorkOrder): RecordOf<"work_order"> | null {
  if (!OPEN_WORK_ORDER.has(order.primaryWorkOrderStatusID)) return null;
  if (order.isInternal !== false || !order.isSharedWithTenant) return null;
  if (order.propertyID === null || order.unitID === null) return null;
  const description = htmlToText(order.description ?? "");
  const firstLine = description.split("\n")[0] ?? "";
  const sentence =
    /^.+?[.!?](?=\s+[A-Z"'(]|$)/.exec(firstLine)?.[0].replace(/\.$/, "") ?? firstLine;
  const title =
    sentence.length > TITLE_MAX ? `${sentence.slice(0, TITLE_MAX - 1).trimEnd()}…` : sentence;
  return {
    entity: "work_order",
    externalId: order.workOrderID,
    propertyExternalId: order.propertyID,
    unitExternalId: order.unitID,
    status: order.vendorContactID === null ? "open" : "assigned",
    priority:
      order.priorityID === "4" ? "emergency" : order.priorityID === "3" ? "urgent" : "routine",
    title: title || `Work order ${order.workOrderNumber}`,
    description,
  };
}
