import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { metrics } from "@opentelemetry/api";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { createMetrics } from "../../src/metrics.js";
import { PROHIBITED_KEYS } from "../../src/telemetry/catalog.js";

type Site = {
  signal: "metric" | "span";
  at: string;
  keys: string[];
  instrument?: string | undefined;
};

const INSTRUMENTS = new Set(Object.keys(createMetrics(metrics.getMeter("call-sites"))));

const METRIC_LABELS = new Set([
  "channel",
  "provider",
  "status",
  "reason",
  "tier",
  "tool",
  "outcome",
  "urgency",
  "kind",
  "status_class",
  "entity",
  "action",
  "result",
  "model",
  "gen_ai.request.model",
  "gen_ai.token.type",
]);

function keysOf(node: ts.Expression | undefined): string[] {
  if (node === undefined) return [];
  if (!ts.isObjectLiteralExpression(node)) return ["<expression>"];
  return node.properties.map((property) => {
    if (
      (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
    ) {
      return property.name.text;
    }
    return "<computed>";
  });
}

function instrumentOf(node: ts.Expression): boolean {
  const target = ts.isNonNullExpression(node) ? node.expression : node;
  if (!ts.isPropertyAccessExpression(target)) return false;
  const name = target.name.text;
  if (INSTRUMENTS.has(name)) return /metrics\??$/.test(target.expression.getText());
  return name.endsWith("Counter") && INSTRUMENTS.has(name.slice(0, -"Counter".length));
}

function instrumentName(node: ts.Expression): string | undefined {
  const target = ts.isNonNullExpression(node) ? node.expression : node;
  return ts.isPropertyAccessExpression(target) ? target.name.text : undefined;
}

function callSites(): Site[] {
  const files = execFileSync("git", ["ls-files", "src"], { encoding: "utf8" })
    .split("\n")
    .filter((path) => path.endsWith(".ts"));
  const sites: Site[] = [];
  for (const path of files) {
    const source = ts.createSourceFile(
      path,
      readFileSync(path, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const at = `${path}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
        const callee = node.expression;
        if (ts.isPropertyAccessExpression(callee)) {
          const method = callee.name.text;
          if ((method === "add" || method === "record") && instrumentOf(callee.expression)) {
            sites.push({
              signal: "metric",
              at,
              keys: keysOf(node.arguments[1]),
              instrument: instrumentName(callee.expression),
            });
          }
          if (method === "setAttributes" && /span$/i.test(callee.expression.getText())) {
            sites.push({ signal: "span", at, keys: keysOf(node.arguments[0]) });
          }
          if (method === "setAttribute" && /span$/i.test(callee.expression.getText())) {
            const key = node.arguments[0];
            sites.push({
              signal: "span",
              at,
              keys: [key && ts.isStringLiteral(key) ? key.text : "<expression>"],
            });
          }
        }
        if (ts.isIdentifier(callee) && callee.text === "counted") {
          const instrument = node.arguments[0];
          if (instrument && instrumentOf(instrument)) {
            sites.push({ signal: "metric", at, keys: keysOf(node.arguments[1]) });
          }
        }
        if (ts.isIdentifier(callee) && callee.text === "startSpan") {
          sites.push({ signal: "span", at, keys: keysOf(node.arguments[1]) });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return sites;
}

const SITES = callSites();

describe("the attributes each telemetry call site attaches", () => {
  it("finds the metric and span call sites it checks", () => {
    expect(SITES.filter((site) => site.signal === "metric").length).toBeGreaterThan(20);
    expect(SITES.filter((site) => site.signal === "span").length).toBeGreaterThan(10);
  });

  it("labels every metric with bounded keys only, never a tenant or call id", () => {
    const unbounded = SITES.filter((site) => site.signal === "metric").flatMap((site) =>
      site.keys.filter((key) => !METRIC_LABELS.has(key)).map((key) => `${site.at} ${key}`),
    );
    expect(unbounded).toEqual([]);
  });

  it("writes the call-ended counter and the call duration only through countCallEnded", () => {
    const direct = SITES.filter(
      (site) =>
        (site.instrument === "callsEnded" || site.instrument === "callDuration") &&
        !site.at.startsWith("src/metrics.ts:"),
    ).map((site) => site.at);
    expect(direct).toEqual([]);
    expect(
      SITES.filter((site) => site.instrument === "callsEnded" || site.instrument === "callDuration")
        .length,
    ).toBe(2);
  });

  it("keeps every prohibited key off metric labels and span attributes", () => {
    const prohibited = new Set<string>(PROHIBITED_KEYS);
    const found = SITES.flatMap((site) =>
      site.keys.filter((key) => prohibited.has(key)).map((key) => `${site.at} ${key}`),
    );
    expect(found).toEqual([]);
  });
});
