import type { Workflow } from "./config.js";

const OPERATIONS = {
  report_repair: ["lookup_resident", "reject_caller_recognition", "create_work_order"],
  request_status: [
    "lookup_resident",
    "reject_caller_recognition",
    "get_open_work_orders",
    "add_work_order_note",
  ],
  emergencies: [],
  document_answers: ["search_documents"],
  leasing_inquiry: ["search_documents", "save_leasing_inquiry"],
  availability_answers: ["search_listings"],
  tours: ["tour_slots", "tour_book", "tour_find", "tour_move", "tour_cancel", "tour_interest"],
  custom: ["search_documents", "save_office_message"],
} as const;

export function workflowPermitsOperation(
  workflow: Workflow | null,
  operation: string,
  verified: boolean,
  identificationExhausted = false,
): boolean {
  if (operation === "escalate_emergency" || operation === "end_call") return true;
  if (operation === "get_property_facts") return workflow === null || workflow.enabled;
  if (!workflow?.enabled) return false;
  if (workflow.kind === "custom" && operation === "lookup_resident")
    return workflow.identification !== "not_needed";
  const kind = workflow.kind === "custom" ? "custom" : workflow.builtinId;
  const allowed: readonly string[] = OPERATIONS[kind];
  if (!allowed.includes(operation)) return false;
  if (operation === "lookup_resident" || operation === "reject_caller_recognition") return true;
  if (operation === "get_open_work_orders" || operation === "add_work_order_note") return verified;
  if (workflow.identification === "required") return verified;
  if (workflow.identification === "try_then_continue") return verified || identificationExhausted;
  return true;
}
