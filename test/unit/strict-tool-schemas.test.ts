import type Anthropic from "@anthropic-ai/sdk";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { buildTools, type ToolContext } from "../../src/agent/tools.js";
import { SEARCH_DOCUMENTS_TOOL, SUBMIT_TRIAGE_TOOL } from "../../src/triage/schema.js";

const documentedLimits =
  "https://platform.claude.com/docs/en/build-with-claude/structured-outputs#json-schema-limitations";
const voice = buildTools({ log: pino({ level: "silent" }) } as ToolContext).definitions;
const triage = [SEARCH_DOCUMENTS_TOOL, SUBMIT_TRIAGE_TOOL];
const keywords = new Set([
  "type",
  "description",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "anyOf",
  "minItems",
  "format",
  "default",
  "title",
]);
const formats = new Set([
  "date-time",
  "time",
  "date",
  "duration",
  "email",
  "hostname",
  "uri",
  "ipv4",
  "ipv6",
  "uuid",
]);
const types = new Set(["object", "array", "string", "integer", "number", "boolean", "null"]);

function assertStrictSchemas(tools: Anthropic.Tool[]): void {
  let optional = 0;
  let unions = 0;
  const visit = (value: unknown, path: string): void => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error(`${path}: expected schema object`);
    const schema = value as Record<string, unknown>;
    for (const key of Object.keys(schema)) {
      if (!keywords.has(key))
        throw new Error(
          `${path}.${key}: outside the project's supported strict-schema subset; check ${documentedLimits}`,
        );
    }
    if (schema.anyOf !== undefined) {
      if (!Array.isArray(schema.anyOf) || schema.anyOf.length === 0)
        throw new Error(`${path}: anyOf must be a non-empty schema array`);
      unions++;
      for (const [index, branch] of schema.anyOf.entries())
        visit(branch, `${path}.anyOf[${index}]`);
    }
    const declared = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!schema.anyOf && declared.some((type) => typeof type !== "string" || !types.has(type)))
      throw new Error(`${path}: unsupported type`);
    if (Array.isArray(schema.type)) unions++;
    if (schema.enum) {
      if (Array.isArray(schema.type))
        throw new Error(
          `${path}: enum with a type array is rejected by strict tool mode; use typed anyOf branches`,
        );
      if (
        !Array.isArray(schema.enum) ||
        schema.enum.some(
          (entry) => entry !== null && !["string", "number", "boolean"].includes(typeof entry),
        )
      )
        throw new Error(`${path}: enum must contain primitive values`);
      for (const entry of schema.enum) {
        const type = entry === null ? "null" : typeof entry;
        if (schema.type !== type && !(schema.type === "integer" && Number.isInteger(entry)))
          throw new Error(`${path}: enum does not match type`);
      }
    }
    if (schema.format !== undefined && !formats.has(String(schema.format)))
      throw new Error(`${path}: unsupported format`);
    if (schema.minItems !== undefined && schema.minItems !== 0 && schema.minItems !== 1)
      throw new Error(`${path}: minItems supports only 0 or 1`);
    if (declared.includes("object")) {
      if (schema.additionalProperties !== false)
        throw new Error(`${path}: additionalProperties must be false`);
      const properties = schema.properties as Record<string, unknown>;
      const required = schema.required as unknown[];
      if (!properties || !Array.isArray(required))
        throw new Error(`${path}: properties and required must be explicit`);
      optional += Object.keys(properties).filter((key) => !required.includes(key)).length;
      for (const [key, property] of Object.entries(properties))
        visit(property, `${path}.properties.${key}`);
    }
    if (declared.includes("array")) visit(schema.items, `${path}.items`);
  };
  if (tools.length > 20) throw new Error("More than 20 strict tools");
  for (const tool of tools) {
    if (tool.strict !== true) throw new Error(`${tool.name}: strict mode must stay enabled`);
    visit(tool.input_schema, tool.name);
  }
  if (optional > 24 || unions > 16)
    throw new Error("Strict-schema request complexity limit exceeded");
}

describe("all model-facing strict tool schemas", () => {
  it.each([
    ["voice", voice],
    ["triage", triage],
  ] as const)(
    "keeps the complete %s request within the documented supported subset",
    (_name, tools) => {
      expect(() => assertStrictSchemas([...tools])).not.toThrow();
    },
  );

  it("detects both live-call regressions instead of accepting generic valid JSON Schema", () => {
    const emergency = structuredClone(voice.find((tool) => tool.name === "escalate_emergency"));
    if (!emergency?.input_schema.properties) throw new Error("Missing emergency tool");
    (emergency.input_schema.properties as Record<string, unknown>).category = {
      type: ["string", "null"],
      enum: ["plumbing", null],
    };
    expect(() => assertStrictSchemas([emergency])).toThrow(/enum with a type array/);
    const submit = structuredClone(SUBMIT_TRIAGE_TOOL);
    const citations = (submit.input_schema.properties as Record<string, unknown>)
      .citations as Record<string, unknown>;
    citations.maxItems = 6;
    expect(() => assertStrictSchemas([submit])).toThrow(/maxItems/);
  });

  it.each([
    "minimum",
    "maximum",
    "multipleOf",
    "minLength",
    "maxLength",
    "pattern",
    "maxItems",
    "uniqueItems",
    "minProperties",
    "maxProperties",
  ])("rejects unreviewed %s constraints outside the project subset", (keyword) => {
    const tool: Anthropic.Tool = {
      name: "nested",
      strict: true,
      input_schema: {
        type: "object",
        properties: { nested: { type: "array", items: { type: "string", [keyword]: 2 } } },
        required: ["nested"],
        additionalProperties: false,
      },
    };
    expect(() => assertStrictSchemas([tool])).toThrow(keyword);
  });

  it("rejects unsupported array minima, formats and open objects", () => {
    for (const property of [
      { type: "array", minItems: 2, items: { type: "string" } },
      { type: "string", format: "password" },
      { type: "object", properties: {}, required: [], additionalProperties: true },
    ]) {
      expect(() =>
        assertStrictSchemas([
          {
            name: "invalid",
            strict: true,
            input_schema: {
              type: "object",
              properties: { value: property },
              required: ["value"],
              additionalProperties: false,
            },
          },
        ]),
      ).toThrow();
    }
  });

  it.each([true, "string", [], {}])("rejects malformed anyOf branches (%s)", (anyOf) => {
    expect(() =>
      assertStrictSchemas([
        {
          name: "invalid",
          strict: true,
          input_schema: {
            type: "object",
            properties: { value: { anyOf } },
            required: ["value"],
            additionalProperties: false,
          },
        },
      ]),
    ).toThrow(/anyOf/);
  });
});
