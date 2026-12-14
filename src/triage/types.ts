import type { IssueCategory, Responsibility, TriageCitation, Urgency } from "../db/schema.js";

export type TriageInput = {
  orgId: string;
  propertyId: string | null;
  allowedPropertyIds?: readonly string[];
  text: string;
  context: {
    propertyName?: string;
    propertyNotes?: string | null;
    residentName?: string | null;
    unitLabel?: string | null;
    receivedAt?: Date;
    timezone?: string | null;
  };
};

export type TriageResult = {
  category: IssueCategory;
  urgency: Urgency;
  responsibility: Responsibility;
  summary: string;
  recommendedAction: string;
  requiresVendor: boolean;
  vendorTrade: string | null;
  citations: TriageCitation[];
  confidence: number;
  workOrderTitle: string;
  model: string;
  raw: Record<string, unknown>;
};

export interface TriageRunner {
  run(input: TriageInput): Promise<TriageResult>;
  readonly model?: string;
}
