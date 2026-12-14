import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GLOBAL_VALUE_FLAGS, parseCliArgs } from "../../src/cli/operations.js";
import { OPERATIONS, operationByCli, operationById } from "../../src/operations/registry.js";
import type { Operation } from "../../src/operations/types.js";

const skill = readFileSync(new URL("../../skills/tangerine/SKILL.md", import.meta.url), "utf8");
const agents = readFileSync(new URL("../../docs/headless/AGENTS.md", import.meta.url), "utf8");
const FILE_PATH = /[\w./-]*\/[\w./-]+/g;

const PIPELINE_VALUE_FLAGS = new Set([
  "mode",
  "data-dir",
  "api-url",
  "api-key",
  "org",
  "format",
  "idempotency-key",
  "credential-file",
  "transport",
  "port",
  "host",
  "path",
]);

const PIPELINE_BARE_FLAGS = new Set([
  "yes",
  "dry-run",
  "all",
  "envelope",
  "quiet",
  "verbose",
  "help",
]);

const CLI_ONLY_COMMANDS = new Set(["mcp", "version"]);
const MCP_VALUE_FLAGS = new Set(["transport", "port", "host", "path", "org", "data-dir"]);
const MCP_BARE_FLAGS = new Set(["verbose"]);

function commandsInSkill(markdown: string): string[] {
  const commands = new Set<string>();
  for (const fence of markdown.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
    for (const line of (fence[1] ?? "").split("\n")) {
      addCommand(commands, line.trim().replace(/^\$\s+/, ""));
    }
  }
  for (const span of markdown.matchAll(/`([^`\n]+)`/g)) {
    addCommand(commands, span[1] ?? "");
  }
  return [...commands];
}

function addCommand(commands: Set<string>, text: string): void {
  const start = text.indexOf("tangerine ");
  if (start < 0) return;
  const command = cutAtShellSyntax(text.slice(start)).trim();
  if (command.length > 0) commands.add(command);
}

function cutAtShellSyntax(text: string): string {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const char = text[i] ?? "";
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    const before = text[i - 1] ?? "";
    if (char === "#" && /\s/.test(before)) return text.slice(0, i);
    if (char === "|" || char === ">" || char === "<" || char === ";") return text.slice(0, i);
    if (char === "&" && text[i + 1] === "&") return text.slice(0, i);
  }
  return text;
}

function tokenize(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  let started = false;
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
}

function inputShape(op: Operation): Record<string, unknown> {
  return (op.input as unknown as { shape?: Record<string, unknown> }).shape ?? {};
}

const commands = commandsInSkill(skill);

describe("skill contract", () => {
  it("has commands to check", () => {
    expect(commands.length).toBeGreaterThan(10);
  });

  it("resolves every tangerine command to a registered operation or a CLI-only transport", () => {
    for (const command of commands) {
      const argv = tokenize(command);
      if (argv[0] === "tangerine") argv.shift();
      const parsed = parseCliArgs(argv);
      const first = parsed.words[0];
      if (first !== undefined && CLI_ONLY_COMMANDS.has(first)) {
        expect(parsed.words.length, `${command}: unexpected arguments`).toBe(1);
        if (first === "mcp") {
          for (const name of Object.keys(parsed.flags)) {
            expect(MCP_VALUE_FLAGS.has(name), `${command}: --${name} is not an mcp flag`).toBe(
              true,
            );
          }
          for (const name of parsed.bare) {
            expect(MCP_BARE_FLAGS.has(name), `${command}: --${name} is not an mcp flag`).toBe(true);
          }
        }
        continue;
      }

      const op = operationByCli(parsed.words);
      expect(op, `${command}: resolves to no operation`).toBeDefined();
      if (!op) continue;

      const shape = inputShape(op);
      for (const name of Object.keys(parsed.flags)) {
        if (PIPELINE_VALUE_FLAGS.has(name)) {
          if (name === "idempotency-key") {
            expect(op.risk, `${command}: --idempotency-key on a read`).not.toBe("read");
          }
          continue;
        }
        expect(shape, `${command}: --${name} is not in ${op.id}'s input schema`).toHaveProperty(
          name,
        );
      }
      for (const name of parsed.bare) {
        if (PIPELINE_BARE_FLAGS.has(name)) {
          if (name === "yes") {
            expect(op.risk, `${command}: --yes on a ${op.risk} operation`).toBe("destructive");
          }
          if (name === "dry-run") {
            expect(
              op.risk === "destructive" || op.risk === "routing" || op.plan !== undefined,
              `${command}: --dry-run on an operation with no plan`,
            ).toBe(true);
          }
          continue;
        }
        expect(shape, `${command}: --${name} is not in ${op.id}'s input schema`).toHaveProperty(
          name,
        );
      }
    }
  });

  it("names only operation ids that the registry declares", () => {
    const pattern = /\b[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*\b/g;
    const withoutPaths = skill.replace(FILE_PATH, " ");
    const NOT_AN_ID = new Set([
      "result",
      "error",
      "data",
      "params",
      "input",
      "meta",
      "tools",
      "res",
      "file",
    ]);
    const mentioned = new Set(
      (withoutPaths.match(pattern) ?? []).filter(
        (word) =>
          !word.includes(".md") &&
          !word.includes(".json") &&
          !NOT_AN_ID.has(word.split(".")[0] ?? ""),
      ),
    );
    expect(mentioned.size).toBeGreaterThan(5);
    for (const id of mentioned) {
      expect(operationById(id), `SKILL.md names unknown operation ${id}`).toBeDefined();
    }
  });

  it("lists exactly the operations the registry marks local-only", () => {
    const block = skill.match(/<!-- local-only:start -->([\s\S]*?)<!-- local-only:end -->/);
    expect(block, "SKILL.md lost its local-only block").not.toBeNull();
    const listed = new Set(
      (block?.[1] ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("```")),
    );
    const expected = new Set(OPERATIONS.filter((op) => op.localOnly).map((op) => op.id));
    expect(listed).toEqual(expected);
  });

  it("ships the operator block and points it at the skill", () => {
    expect(agents).toContain("skills/tangerine/SKILL.md");
    expect(agents.length).toBeGreaterThan(500);
  });
});

describe("pipeline value flags", () => {
  it("are the CLI's global value flags minus the operation fields limit and cursor", () => {
    expect(PIPELINE_VALUE_FLAGS.has("limit")).toBe(false);
    expect(PIPELINE_VALUE_FLAGS.has("cursor")).toBe(false);
    expect([...PIPELINE_VALUE_FLAGS, "limit", "cursor"].sort()).toEqual(
      [...GLOBAL_VALUE_FLAGS].sort(),
    );
  });
});
