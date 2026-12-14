import { workOrderToJson } from "../storage/serialize.js";
import type { WorkOrder } from "../storage/types.js";
import { allowedEvents } from "../work-orders/work-order-lifecycle.js";

export function scopedWorkOrderToJson(row: WorkOrder, propertyIds: readonly string[] | null) {
  const result = {
    ...workOrderToJson(row),
    allowedEvents: allowedEvents(row.status),
    refusalReason: null,
  };
  if (propertyIds === null) return result;
  return { ...result, unitId: null, residentId: null, callId: null, triageId: null };
}
