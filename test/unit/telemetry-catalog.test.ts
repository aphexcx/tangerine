import { readFileSync } from "node:fs";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { buildTools, type ToolContext } from "../../src/agent/tools.js";
import type { HandoffReason } from "../../src/agent/types.js";
import {
  callChannels,
  callProviders,
  callStatuses,
  documentKinds,
  EVENT_TYPES,
  issueCategories,
  responsibilities,
  urgencies,
} from "../../src/db/schema.js";
import { RECOGNITION_MISSES } from "../../src/integrations/pms/recognition.js";
import { createConnectorRegistry } from "../../src/integrations/pms/registry.js";
import { OPERATIONS } from "../../src/operations/registry.js";
import {
  type AttributeKind,
  CATEGORIES,
  CHANNELS,
  CLOSED_STATUSES,
  CONNECTOR_KINDS,
  DELIVERY_OUTCOMES,
  DOCUMENT_KINDS,
  HANDOFF_REASONS,
  LLM_TURN_ERROR_KINDS,
  type LlmTurnErrorKind,
  LOG_ATTRIBUTE_KEYS,
  LOG_ATTRIBUTE_KINDS,
  LOG_ERROR_ATTRIBUTE_KINDS,
  LOG_EVENT_TYPES,
  LOG_KINDS,
  LOG_OUTCOMES,
  LOG_REASONS,
  OUTCOMES,
  PRIORITIES,
  PROHIBITED_KEYS,
  PROVIDERS,
  RECOGNITION_REASONS,
  RESPONSIBILITIES,
  RETELL_SESSION_STOP_REASONS,
  SPANS,
  spanFamily,
  TOOL_NAMES,
  TRIAGE_ERROR_KINDS,
  USAGE_EVENT_NAMES,
  USAGE_EVENTS,
} from "../../src/telemetry/catalog.js";
import type { TriageErrorKind } from "../../src/triage/runner.js";
import { TRIAGE_ERROR_KINDS as CODE_TRIAGE_KINDS } from "../../src/triage/runner.js";

type SameSet<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

const SOURCES: Array<{
  declared: string;
  values: readonly string[];
  source: string;
  schema: readonly string[];
}> = [
  { declared: "CHANNELS", values: CHANNELS, source: "callChannels", schema: callChannels },
  { declared: "PROVIDERS", values: PROVIDERS, source: "callProviders", schema: callProviders },
  {
    declared: "CLOSED_STATUSES",
    values: CLOSED_STATUSES,
    source: "callStatuses minus in_progress",
    schema: callStatuses.filter((status) => status !== "in_progress"),
  },
  { declared: "PRIORITIES", values: PRIORITIES, source: "urgencies", schema: urgencies },
  {
    declared: "CATEGORIES",
    values: CATEGORIES,
    source: "issueCategories",
    schema: issueCategories,
  },
  {
    declared: "RESPONSIBILITIES",
    values: RESPONSIBILITIES,
    source: "responsibilities",
    schema: responsibilities,
  },
];

describe("the telemetry catalog against the schema", () => {
  it.each(SOURCES)("$declared is a subset of $source", ({ values, schema }) => {
    expect(values.filter((value) => !schema.includes(value))).toEqual([]);
  });

  it.each(SOURCES)("$declared names every value of $source", ({ values, schema }) => {
    expect(schema.filter((value) => !values.includes(value))).toEqual([]);
  });

  it("leaves in_progress out of the closed statuses, because no closed row can hold it", () => {
    expect(callStatuses).toContain("in_progress");
    expect(CLOSED_STATUSES).not.toContain("in_progress");
  });

  it("declares exactly the handoff reasons the agent can end a call with", () => {
    const reasons: readonly HandoffReason[] = HANDOFF_REASONS;
    const exact: SameSet<(typeof HANDOFF_REASONS)[number], HandoffReason> = true;
    expect(exact).toBe(true);
    expect(new Set(reasons).size).toBe(HANDOFF_REASONS.length);
  });
});

describe("the sets the log bridge and the recognition counter are held to", () => {
  it("counts every recognition miss the code can produce, and nothing it cannot", () => {
    const declared = RECOGNITION_REASONS.filter(
      (reason) => reason !== "none" && reason !== "other",
    );
    expect([...declared].sort()).toEqual([...RECOGNITION_MISSES].sort());
  });

  it("names exactly the document kinds the schema allows", () => {
    expect([...DOCUMENT_KINDS].sort()).toEqual([...documentKinds].sort());
  });

  it("names triage error kinds the error class can carry, plus the worker's fallback", () => {
    const fromError: readonly TriageErrorKind[] = TRIAGE_ERROR_KINDS.filter(
      (kind) => kind !== "unexpected",
    );
    expect([...fromError, "unexpected"]).toEqual([...TRIAGE_ERROR_KINDS]);
  });

  it("carries every kind the error class can raise, not only the ones it names", () => {
    expect([...CODE_TRIAGE_KINDS, "unexpected"].sort()).toEqual([...TRIAGE_ERROR_KINDS].sort());
    type CatalogKind = (typeof TRIAGE_ERROR_KINDS)[number];
    const exact: SameSet<Exclude<CatalogKind, "unexpected">, TriageErrorKind> = true;
    expect(exact).toBe(true);
  });

  it("carries every kind the model-turn classifier can return", () => {
    const exact: SameSet<(typeof LLM_TURN_ERROR_KINDS)[number], LlmTurnErrorKind> = true;
    expect(exact).toBe(true);
  });

  it("names exactly the connectors this build registers", () => {
    expect([...CONNECTOR_KINDS].sort()).toEqual([...createConnectorRegistry().keys()].sort());
  });

  it("carries the event types the schema declares, and no others", () => {
    expect([...LOG_EVENT_TYPES].sort()).toEqual([...EVENT_TYPES].sort());
  });

  it("keeps a log record's reason and outcome inside the vocabularies it borrows from", () => {
    const stopReasons = [
      "watchdog",
      "invalid_frame",
      "lease_lost",
      "finalized",
      "drain",
      "shutdown",
      "socket_error",
      "sync_rejected",
      "stale_epoch",
      "publish_failed",
      "processing_failed",
      "identity_switch",
    ];
    expect([...RETELL_SESSION_STOP_REASONS]).toEqual(stopReasons);
    expect([...LOG_REASONS]).toEqual([
      ...HANDOFF_REASONS,
      "status_callback_missing",
      ...stopReasons,
    ]);
    expect(
      LOG_OUTCOMES.filter(
        (outcome) => ![...OUTCOMES, ...DELIVERY_OUTCOMES, "completed", "skipped"].includes(outcome),
      ),
    ).toEqual([]);
  });

  it("has a log kind set that covers every domain the key serves", () => {
    const covered = [
      ...DOCUMENT_KINDS,
      ...TRIAGE_ERROR_KINDS,
      ...CONNECTOR_KINDS,
      ...LLM_TURN_ERROR_KINDS,
    ];
    expect(covered.filter((kind) => !LOG_KINDS.includes(kind))).toEqual([]);
  });

  it("gives every promoted log key a declared kind", () => {
    const KINDS = new Set(["enum", "bool", "count", "duration", "tokens", "model", "id", "hash"]);
    const missing = LOG_ATTRIBUTE_KEYS.filter((key) => !Object.hasOwn(LOG_ATTRIBUTE_KINDS, key));
    expect(missing).toEqual([]);
    expect(LOG_KINDS.length).toBeGreaterThan(0);
    expect(LOG_ATTRIBUTE_KEYS.filter((key) => !KINDS.has(LOG_ATTRIBUTE_KINDS[key].kind))).toEqual(
      [],
    );
  });
});

describe("the telemetry catalog as a wire contract", () => {
  it("names every usage event in the tangerine namespace", () => {
    expect(USAGE_EVENT_NAMES.filter((name) => !name.startsWith("tangerine."))).toEqual([]);
  });

  it("registers exactly the tools the agent registers", () => {
    const registered = buildTools({
      log: pino({ level: "silent" }),
      ctx: { workflowSelectionEnabled: true },
      customMessage: {
        transact: async () => {
          throw new Error("not invoked");
        },
      },
    } as unknown as ToolContext)
      .definitions.map((tool) => tool.name)
      .filter((name) => name !== "select_workflow");
    expect([...TOOL_NAMES].sort()).toEqual([...registered].sort());
  });

  it("promotes no key that is prohibited, and never the over-loaded status", () => {
    const prohibited = new Set<string>(PROHIBITED_KEYS);
    expect(LOG_ATTRIBUTE_KEYS.filter((key) => prohibited.has(key))).toEqual([]);
    expect(LOG_ATTRIBUTE_KEYS).not.toContain("status");
  });

  it("declares no prohibited key on any usage event", () => {
    const prohibited = new Set<string>(PROHIBITED_KEYS);
    const declared = Object.entries(USAGE_EVENTS).flatMap(([event, attributes]) =>
      Object.keys(attributes)
        .filter((key) => prohibited.has(key))
        .map((key) => `${event} ${key}`),
    );
    expect(declared).toEqual([]);
  });
});

const CATALOG_MD = readFileSync(
  new URL("../../docs/observability/CATALOG.md", import.meta.url),
  "utf8",
);

function section(heading: string): string {
  const start = CATALOG_MD.indexOf(`\n## ${heading}\n`);
  if (start < 0) throw new Error(`CATALOG.md has no section ${heading}`);
  const end = CATALOG_MD.indexOf("\n## ", start + 1);
  return CATALOG_MD.slice(start, end < 0 ? undefined : end);
}

function tableRows(text: string): string[][] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("|") && !/^\|\s*-/.test(line))
    .slice(1)
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );
}

const ticked = (cell = "") => [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "");
const first = (cell = "") => ticked(cell)[0] ?? "";

describe("CATALOG.md against catalog.ts", () => {
  const events = section("Events (v1)")
    .split(/\n### /)
    .slice(1)
    .map((block) => ({ name: first(block.split("\n")[0]), rows: tableRows(block) }));

  it("documents exactly the usage events the catalog declares", () => {
    expect(events.map((event) => event.name).sort()).toEqual([...USAGE_EVENT_NAMES].sort());
  });

  it("documents each usage event's attributes with their declared kind, and an enum's values where it lists them", () => {
    for (const { name, rows } of events) {
      const declared: Record<string, AttributeKind> =
        USAGE_EVENTS[name as keyof typeof USAGE_EVENTS];
      expect(rows.map(([cell]) => first(cell)).sort(), name).toEqual(Object.keys(declared).sort());
      for (const [cell, type = "", values = ""] of rows) {
        const key = first(cell);
        const kind = declared[key];
        expect(type.split(",")[0], `${name} ${key}`).toBe(kind?.kind);
        if (kind?.kind !== "enum" || !/^(`[^`]+`)(, `[^`]+`)*$/.test(values)) continue;
        expect(ticked(values).sort(), `${name} ${key}`).toEqual([...kind.values].sort());
      }
    }
  });

  it("documents exactly the spans the catalog declares, with their attributes", () => {
    const documented = Object.fromEntries(
      tableRows(section("Spans")).map(([name, , attributes]) => [
        first(name).replace(/<[a-z]+>$/, "*"),
        ticked(attributes).sort(),
      ]),
    );
    expect(documented).toEqual(
      Object.fromEntries(Object.entries(SPANS).map(([name, keys]) => [name, [...keys].sort()])),
    );
  });

  it("accepts the span name supplied by every operation descriptor", () => {
    for (const { id } of OPERATIONS) {
      expect(spanFamily(`operation.${id}`), id).toBe("operation.*");
    }
  });

  it("documents exactly the log keys the bridge promotes", () => {
    const block = section("Log records").split("```")[1] ?? "";
    expect(block.split(/\s+/).filter(Boolean).sort()).toEqual(
      [...LOG_ATTRIBUTE_KEYS, ...Object.keys(LOG_ERROR_ATTRIBUTE_KINDS)].sort(),
    );
  });
});
