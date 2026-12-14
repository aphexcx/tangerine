import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../../src", import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

const MUTATORS = new Set([
  "set",
  "add",
  "delete",
  "clear",
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
]);

function mutableModuleBindings(path: string): string[] {
  const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const declared = new Map<string, boolean>();
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name)) declared.set(declaration.name.text, !isConst);
    }
  }
  const mutated = new Set([...declared].filter(([, isLet]) => isLet).map(([name]) => name));
  const markWrittenThrough = (written: ts.Expression): void => {
    let target = written;
    while (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) {
      target = target.expression;
    }
    if (ts.isIdentifier(target) && target !== written && declared.has(target.text)) {
      mutated.add(target.text);
    }
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      markWrittenThrough(node.left);
    }
    if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken ||
        node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      markWrittenThrough(node.operand);
    }
    if (ts.isDeleteExpression(node)) markWrittenThrough(node.expression);
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(file) === "Object.assign" &&
      node.arguments[0] &&
      ts.isIdentifier(node.arguments[0]) &&
      declared.has(node.arguments[0].text)
    ) {
      mutated.add(node.arguments[0].text);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      MUTATORS.has(node.expression.name.text) &&
      declared.has(node.expression.expression.text)
    ) {
      mutated.add(node.expression.expression.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return [...mutated].sort();
}

describe("module-level state", () => {
  it("is limited to the process-wide holders the composition root does not pass through Deps", () => {
    const holders = Object.fromEntries(
      sources(SRC).flatMap((path) => {
        const names = mutableModuleBindings(path);
        return names.length === 0 ? [] : [[relative(SRC, path), names]];
      }),
    );
    expect(holders).toEqual({
      "db/migrate.ts": ["cachedJournal"],
      "http/errors.ts": ["alreadySafe"],
      "integrations/pms/connectors/buildium/pacing.ts": ["queues"],
      "telemetry/usage.ts": ["rejectedCounter", "state"],
      "version.ts": ["cachedVersion"],
    });
  });
});
