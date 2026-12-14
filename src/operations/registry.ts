import { backupOperations } from "./handlers/backup.js";
import { callOperations } from "./handlers/calls.js";
import { documentOperations } from "./handlers/documents.js";
import { eventOperations } from "./handlers/events.js";
import { leadOperations } from "./handlers/leads.js";
import { lineOperations } from "./handlers/lines.js";
import { listingOperations } from "./handlers/listings.js";
import { localOperations } from "./handlers/local.js";
import { notificationOperations } from "./handlers/notifications.js";
import { numberOperations } from "./handlers/numbers.js";
import { officeMessageOperations } from "./handlers/office-messages.js";
import { organizationOperations } from "./handlers/organization.js";
import { pmsOperations } from "./handlers/pms.js";
import { portfolioOperations } from "./handlers/portfolio.js";
import { reportOperations } from "./handlers/reports.js";
import { residentImportOperations } from "./handlers/resident-imports.js";
import { tourOperations } from "./handlers/tours.js";
import { triageOperations } from "./handlers/triage.js";
import { webhookOperations } from "./handlers/webhooks.js";
import { workOrderNoteOperations } from "./handlers/work-order-notes.js";
import { workOrderOperations } from "./handlers/work-orders.js";
import { describeSchema } from "./schema.js";
import { cliWords, defineOperation, type Operation } from "./types.js";

const OPERATION_LIST: readonly Operation[] = [
  ...organizationOperations,
  ...portfolioOperations,
  ...listingOperations,
  ...tourOperations,
  ...residentImportOperations,
  ...documentOperations,
  ...callOperations,
  ...officeMessageOperations,
  ...notificationOperations,
  ...leadOperations,
  ...workOrderOperations,
  ...workOrderNoteOperations,
  ...triageOperations,
  ...webhookOperations,
  ...eventOperations,
  ...pmsOperations,
  ...localOperations,
  ...lineOperations,
  ...numberOperations,
  ...reportOperations,
  ...backupOperations,
];

const schemaOperation = defineOperation({
  id: "schema.describe",
  propertyScope: "refused",
  summary: "Print every operation, its flags and its JSON Schema",
  risk: "read",
  localOnly: true,
  instanceWide: true,
  cli: ["schema"],
  unpaginated: true,
  handler: async () => describeSchema(OPERATIONS),
});

export const OPERATIONS: readonly Operation[] = [...OPERATION_LIST, schemaOperation];

const byId = new Map(OPERATIONS.map((op) => [op.id, op]));

export function operationById(id: string): Operation | undefined {
  return byId.get(id);
}

export function operationByCli(words: readonly string[]): Operation | undefined {
  const path = words.join(" ");
  return OPERATIONS.find((op) => {
    const candidate = cliPathOf(op);
    return candidate === path;
  });
}

function cliPathOf(op: Operation): string | null {
  const words = cliWords(op);
  return words ? words.join(" ") : null;
}
