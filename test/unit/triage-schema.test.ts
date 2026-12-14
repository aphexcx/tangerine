import { describe, expect, it } from "vitest";
import type { CallTurn } from "../../src/db/schema.js";
import {
  SEARCH_DOCUMENTS_TOOL,
  SUBMIT_TRIAGE_TOOL,
  TriageValidationError,
  validateTriage,
} from "../../src/triage/schema.js";
import {
  dtmfTurnContent,
  hasCallerSpeech,
  isDtmfOnly,
  transcriptFromTurns,
} from "../../src/triage/transcript.js";

const CHUNK_A = "11111111-1111-1111-1111-111111111111";
const CHUNK_B = "22222222-2222-2222-2222-222222222222";
const DOC = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const CHUNK_A_TEXT = "Water heater failures are the landlord's responsibility.";
const known = new Map([[CHUNK_A, { documentId: DOC, content: CHUNK_A_TEXT }]]);

const valid = () => ({
  category: "plumbing",
  urgency: "urgent",
  responsibility: "landlord",
  summary: "No hot water since this morning.",
  recommended_action: "Dispatch plumber to inspect the water heater.",
  requires_vendor: true,
  vendor_trade: "plumber",
  citations: [
    { chunk_id: CHUNK_A, quote: "Water heater failures are the landlord's responsibility." },
  ],
  confidence: 0.9,
  work_order_title: "Inspect water heater",
});

describe("validateTriage", () => {
  it("rejects garbage", () => {
    expect(() => validateTriage(null, known, "m")).toThrow(TriageValidationError);
    expect(() => validateTriage("text", known, "m")).toThrow(TriageValidationError);
    expect(() => validateTriage({}, known, "m")).toThrow(TriageValidationError);
  });

  it("rejects unknown enum values, overlong strings, extra keys and too many citations", () => {
    expect(() => validateTriage({ ...valid(), category: "roof" }, known, "m")).toThrow(
      TriageValidationError,
    );
    expect(() => validateTriage({ ...valid(), urgency: "critical" }, known, "m")).toThrow(
      /urgency/,
    );
    expect(() => validateTriage({ ...valid(), summary: "x".repeat(601) }, known, "m")).toThrow(
      /summary/,
    );
    expect(() => validateTriage({ ...valid(), work_order_title: "" }, known, "m")).toThrow(
      /work_order_title/,
    );
    expect(() => validateTriage({ ...valid(), extra: 1 }, known, "m")).toThrow(/extra/);
    expect(() => validateTriage({ ...valid(), vendor_trade: undefined }, known, "m")).toThrow(
      /vendor_trade/,
    );
    const citations = Array.from({ length: 7 }, () => ({ chunk_id: CHUNK_A, quote: "q" }));
    expect(() => validateTriage({ ...valid(), citations }, known, "m")).toThrow(/citations/);
  });

  it("maps a valid input to the result shape and keeps the raw input", () => {
    const input = valid();
    const result = validateTriage(input, known, "claude-test");
    expect(result).toEqual({
      category: "plumbing",
      urgency: "urgent",
      responsibility: "landlord",
      summary: input.summary,
      recommendedAction: input.recommended_action,
      requiresVendor: true,
      vendorTrade: "plumber",
      citations: [{ documentId: DOC, chunkId: CHUNK_A, quote: input.citations[0]?.quote }],
      confidence: 0.9,
      workOrderTitle: "Inspect water heater",
      model: "claude-test",
      raw: input,
    });
  });

  it("drops citations whose chunk id was never returned by search", () => {
    const result = validateTriage(
      {
        ...valid(),
        citations: [
          { chunk_id: CHUNK_B, quote: "made up" },
          { chunk_id: CHUNK_A, quote: "landlord's responsibility" },
        ],
      },
      known,
      "m",
    );
    expect(result.citations).toEqual([
      { documentId: DOC, chunkId: CHUNK_A, quote: "landlord's responsibility" },
    ]);
    expect(result.responsibility).toBe("landlord");
  });

  it("drops a citation whose quote is not in the cited chunk and downgrades the ruling", () => {
    const result = validateTriage(
      {
        ...valid(),
        citations: [{ chunk_id: CHUNK_A, quote: "Landlord covers all electrical fixtures" }],
      },
      known,
      "m",
    );
    expect(result.citations).toEqual([]);
    expect(result.responsibility).toBe("unclear");
    expect(result.recommendedAction).toMatch(/\(no policy citation\)$/);
  });

  it("keeps a quote that differs from the chunk only in whitespace, case or quote marks", () => {
    const quote = "  water HEATER failures\n  are the landlord\u2019s   responsibility ";
    const result = validateTriage(
      { ...valid(), citations: [{ chunk_id: CHUNK_A, quote }] },
      known,
      "m",
    );
    expect(result.citations).toEqual([{ documentId: DOC, chunkId: CHUNK_A, quote }]);
    expect(result.responsibility).toBe("landlord");
    expect(() =>
      validateTriage({ ...valid(), citations: [{ chunk_id: CHUNK_A, quote: "   " }] }, known, "m"),
    ).not.toThrow();
    expect(
      validateTriage({ ...valid(), citations: [{ chunk_id: CHUNK_A, quote: "   " }] }, known, "m")
        .citations,
    ).toEqual([]);
  });

  it("downgrades landlord or tenant to unclear when no citation survives", () => {
    for (const responsibility of ["landlord", "tenant"] as const) {
      const result = validateTriage(
        { ...valid(), responsibility, citations: [{ chunk_id: CHUNK_B, quote: "fabricated" }] },
        known,
        "m",
      );
      expect(result.responsibility).toBe("unclear");
      expect(result.citations).toEqual([]);
      expect(result.recommendedAction).toBe(
        "Dispatch plumber to inspect the water heater. (no policy citation)",
      );
    }
    const unclear = validateTriage(
      { ...valid(), responsibility: "unclear", citations: [] },
      known,
      "m",
    );
    expect(unclear.recommendedAction).toBe("Dispatch plumber to inspect the water heater.");
  });

  it("clamps confidence into 0..1", () => {
    expect(validateTriage({ ...valid(), confidence: 1.7 }, known, "m").confidence).toBe(1);
    expect(validateTriage({ ...valid(), confidence: -2 }, known, "m").confidence).toBe(0);
    expect(validateTriage({ ...valid(), confidence: 0.42 }, known, "m").confidence).toBe(0.42);
    expect(() => validateTriage({ ...valid(), confidence: "high" }, known, "m")).toThrow(
      /confidence/,
    );
  });
});

describe("tool definitions", () => {
  it("are strict with every property required and no extras", () => {
    for (const tool of [SUBMIT_TRIAGE_TOOL, SEARCH_DOCUMENTS_TOOL]) {
      expect(tool.strict).toBe(true);
      const schema = tool.input_schema;
      expect(schema.additionalProperties).toBe(false);
      const properties = Object.keys(schema.properties as Record<string, unknown>);
      expect([...(schema.required ?? [])].sort()).toEqual([...properties].sort());
    }
    const props = SUBMIT_TRIAGE_TOOL.input_schema.properties as Record<string, { type: unknown }>;
    expect(props.vendor_trade?.type).toEqual(["string", "null"]);
  });
});

const turn = (seq: number, role: CallTurn["role"], content: string, toolName?: string): CallTurn =>
  ({
    id: `t${seq}`,
    callId: "c",
    seq,
    role,
    content,
    lang: null,
    interrupted: false,
    toolName: toolName ?? null,
    toolInput: null,
    toolOutput: null,
    durationMs: null,
    createdAt: new Date(0),
  }) satisfies CallTurn;

describe("transcript", () => {
  it("renders roles in seq order and keeps DTMF", () => {
    const text = transcriptFromTurns([
      turn(2, "tool", '{"found":1}', "search_documents"),
      turn(0, "agent", "Thanks for calling."),
      turn(1, "caller", "1"),
      turn(3, "caller", "My sink is leaking."),
    ]);
    expect(text).toBe(
      [
        "Agent: Thanks for calling.",
        "Caller: 1",
        'Agent used search_documents: {"found":1}',
        "Caller: My sink is leaking.",
      ].join("\n"),
    );
  });

  it("detects caller speech beyond DTMF", () => {
    expect(hasCallerSpeech([])).toBe(false);
    expect(hasCallerSpeech([turn(0, "agent", "Hello?")])).toBe(false);
    expect(hasCallerSpeech([turn(0, "caller", "  ")])).toBe(false);
    expect(hasCallerSpeech([turn(0, "caller", "[DTMF 5]"), turn(1, "caller", "[DTMF #]")])).toBe(
      false,
    );
    expect(hasCallerSpeech([turn(0, "caller", " [dtmf *] "), turn(1, "caller", "[DTMF 12]")])).toBe(
      false,
    );
    expect(hasCallerSpeech([turn(0, "caller", "[DTMF 5] no heat")])).toBe(true);
    expect(hasCallerSpeech([turn(0, "caller", "[DTMF 5]"), turn(1, "caller", "No heat")])).toBe(
      true,
    );
  });

  it("never counts a keypad turn the relay writes as speech", () => {
    for (const digit of ["0", "5", "9", "*", "#"]) {
      expect(isDtmfOnly(dtmfTurnContent(digit))).toBe(true);
      expect(hasCallerSpeech([turn(0, "caller", dtmfTurnContent(digit))])).toBe(false);
    }
  });

  it("counts digits that STT transcribed from speech as speech", () => {
    for (const spoken of ["204", "5 5 5", "#", "1"]) {
      expect(isDtmfOnly(spoken)).toBe(false);
      expect(hasCallerSpeech([turn(0, "agent", "Which unit?"), turn(1, "caller", spoken)])).toBe(
        true,
      );
    }
  });
});
