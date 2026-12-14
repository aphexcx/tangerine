import type { Workflow } from "../../src/lines/config.js";

export const legacyInquiry: Workflow = {
  id: "inquiry",
  kind: "custom",
  enabled: true,
  name: "Ask about a unit",
  appliesWhen: "The caller asks about a home",
  collectionIds: [],
  details: [
    { label: "Name", type: "text", required: true },
    { label: "Phone", type: "phone", required: true },
    { label: "Move-in date", type: "date", required: true },
    { label: "Bedrooms", type: "number", required: true },
  ],
  identification: "not_needed",
  outcome: "save_office_message",
};

export function legacyInquiryWorkflows(workflows: Workflow[]): Workflow[] {
  return workflows.map((workflow) =>
    workflow.id === "inquiry" ? structuredClone(legacyInquiry) : workflow,
  );
}
