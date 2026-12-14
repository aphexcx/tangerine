import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { issueCategories, responsibilities, type TriageCitation, urgencies } from "../db/schema.js";
import type { Logger } from "../logger.js";
import type { TriageResult } from "./types.js";

export const SubmitTriageInput = z.strictObject({
  category: z.enum(issueCategories),
  urgency: z.enum(urgencies),
  responsibility: z.enum(responsibilities),
  summary: z.string().min(1).max(600),
  recommended_action: z.string().min(1).max(600),
  requires_vendor: z.boolean(),
  vendor_trade: z.string().nullable(),
  citations: z
    .array(z.strictObject({ chunk_id: z.string(), quote: z.string().min(1).max(300) }))
    .max(6),
  confidence: z.number(),
  work_order_title: z.string().min(1).max(80),
});
export type SubmitTriageInput = z.infer<typeof SubmitTriageInput>;

export const SearchDocumentsInput = z.strictObject({ query: z.string().min(1).max(500) });
export type SearchDocumentsInput = z.infer<typeof SearchDocumentsInput>;

export const SEARCH_DOCUMENTS_TOOL: Anthropic.Tool = {
  name: "search_documents",
  description:
    "Full-text search over the property manager's documents for this property: policies, lease terms, vendor lists, emergency procedures, FAQs. Returns up to 6 chunks, each prefixed with its chunk id. Use short literal queries built from the caller's words (the symptom, the appliance, 'responsibility', 'emergency', 'after hours'). Call it as many times as needed before deciding.",
  input_schema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Search terms, for example 'water heater no hot water'.",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
  strict: true,
};

export const SUBMIT_TRIAGE_TOOL: Anthropic.Tool = {
  name: "submit_triage",
  description:
    "Submit the final triage decision. Call exactly once, after searching the documents. Every citation must be a chunk id returned by search_documents in this conversation, with a short verbatim quote from that chunk.",
  input_schema: {
    type: "object",
    properties: {
      category: { type: "string", enum: [...issueCategories] },
      urgency: { type: "string", enum: [...urgencies] },
      responsibility: {
        type: "string",
        enum: [...responsibilities],
        description: "Who pays or acts, per the documents. 'unclear' when no document settles it.",
      },
      summary: {
        type: "string",
        description: "What the caller reported, in two or three sentences. Max 600 characters.",
      },
      recommended_action: {
        type: "string",
        description: "What the property manager should do next. Max 600 characters.",
      },
      requires_vendor: { type: "boolean" },
      vendor_trade: {
        type: ["string", "null"],
        description:
          "Trade to dispatch when requires_vendor is true, e.g. 'plumber'. Null otherwise.",
      },
      citations: {
        type: "array",
        description: "At most 6 citations, each from a chunk returned by search_documents.",
        items: {
          type: "object",
          properties: {
            chunk_id: { type: "string", description: "A chunk id returned by search_documents." },
            quote: {
              type: "string",
              description: "Verbatim excerpt from that chunk. Max 300 characters.",
            },
          },
          required: ["chunk_id", "quote"],
          additionalProperties: false,
        },
      },
      confidence: {
        type: "number",
        description:
          "0 to 1. How confident you are in category, urgency and responsibility together.",
      },
      work_order_title: {
        type: "string",
        description:
          "Short imperative title for a work order, e.g. 'Repair leaking kitchen faucet'. Max 80 characters.",
      },
    },
    required: [
      "category",
      "urgency",
      "responsibility",
      "summary",
      "recommended_action",
      "requires_vendor",
      "vendor_trade",
      "citations",
      "confidence",
      "work_order_title",
    ],
    additionalProperties: false,
  },
  strict: true,
};

export class TriageValidationError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`triage: invalid submit_triage input: ${issues.join("; ")}`);
    this.name = "TriageValidationError";
    this.issues = issues;
  }
}

const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

export type KnownChunk = { documentId: string; content: string };

const normalizeQuote = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, " ")
    .trim();

export function validateTriage(
  input: unknown,
  knownChunks: Map<string, KnownChunk>,
  model: string,
  log?: Logger,
): TriageResult {
  const parsed = SubmitTriageInput.safeParse(input);
  if (!parsed.success) {
    throw new TriageValidationError(
      parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
    );
  }
  const data = parsed.data;

  const citations: TriageCitation[] = [];
  let unknownChunk = 0;
  let misquoted = 0;
  for (const c of data.citations) {
    const known = knownChunks.get(c.chunk_id);
    if (!known) {
      unknownChunk++;
      continue;
    }
    const quote = normalizeQuote(c.quote);
    if (!quote || !normalizeQuote(known.content).includes(quote)) {
      misquoted++;
      continue;
    }
    citations.push({ documentId: known.documentId, chunkId: c.chunk_id, quote: c.quote });
  }
  if (unknownChunk > 0) {
    log?.warn(
      { dropped: unknownChunk, kept: citations.length },
      "triage: dropped citations with unknown chunk ids",
    );
  }
  if (misquoted > 0) {
    log?.warn(
      { dropped: misquoted, kept: citations.length },
      "triage: dropped citations whose quote is not in the cited chunk",
    );
  }

  let responsibility = data.responsibility;
  let recommendedAction = data.recommended_action;
  if (responsibility !== "unclear" && citations.length === 0) {
    log?.info(
      { from: responsibility, to: "unclear" },
      "triage: responsibility downgraded, no policy citation",
    );
    responsibility = "unclear";
    recommendedAction = `${recommendedAction} (no policy citation)`;
  }

  return {
    category: data.category,
    urgency: data.urgency,
    responsibility,
    summary: data.summary,
    recommendedAction,
    requiresVendor: data.requires_vendor,
    vendorTrade: data.vendor_trade,
    citations,
    confidence: clamp01(data.confidence),
    workOrderTitle: data.work_order_title,
    model,
    raw: data,
  };
}
