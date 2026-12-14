import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import console from "node:console";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { posix } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import ts from "typescript";

export const AUTHORIZATIONS_PATH = ".github/authorizations.json";

export const CATEGORIES = {
  "legal-header": "legal or license header",
  "external-constraint":
    "behavior forced by an external dependency, platform, vendor or protocol that cannot be changed",
  "public-api-contract": "public API contract",
  "constraint-link": "link to a constraint the code cannot express",
};

const SCRIPT_KINDS = {
  ".ts": ts.ScriptKind.TS,
  ".mts": ts.ScriptKind.TS,
  ".cts": ts.ScriptKind.TS,
  ".tsx": ts.ScriptKind.TSX,
  ".js": ts.ScriptKind.JS,
  ".mjs": ts.ScriptKind.JS,
  ".cjs": ts.ScriptKind.JS,
  ".jsx": ts.ScriptKind.JSX,
};

const HASH_FORMATS = {
  ".yml": "yaml",
  ".yaml": "yaml",
  ".toml": "toml",
  ".sh": "shell",
  ".bash": "shell",
};

const SHELL_SHEBANG = /^#![ \t]*\S*\/(?:env[ \t]+)?(?:ba|da|k|z)?sh(?:\s|$)/;
const RUN_BLOCK_FILES = /^\.github\/workflows\/[^/]+\.ya?ml$|(?:^|\/)action\.ya?ml$/;

const REFERENCE_DIRECTIVE =
  /^\/\/\/[ \t]*<reference[ \t]+(?:path|types|lib)="[\w@./-]+"(?:[ \t]+resolution-mode="(?:import|require)")?[ \t]*\/>[ \t]*$/;

const PROSE_EXTENSIONS = new Set([".md", ".mdx", ".txt", ".rst", ".adoc"]);

const ENTRY_FIELDS = {
  comment: ["kind", "file", "sha256", "category", "reason", "expires", "approval"],
  file: ["kind", "path", "category", "reason", "expires", "approval"],
};

const APPROVAL_FIELDS = ["by", "at"];
const OPTIONAL_APPROVAL_FIELDS = ["signature"];

const extensionOf = (path) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot).toLowerCase();
};

const formatOf = (path, text) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const extension = extensionOf(path);
  if (extension in SCRIPT_KINDS) return "script";
  if (name === "Dockerfile" || name.startsWith("Dockerfile.") || name.endsWith(".Dockerfile")) {
    return "dockerfile";
  }
  if (name === ".env" || name.startsWith(".env.")) return "dotenv";
  if (name === ".gitignore" || name === ".dockerignore") return "ignore";
  if (extension in HASH_FORMATS) return HASH_FORMATS[extension];
  if (extension === "" && SHELL_SHEBANG.test(text)) return "shell";
  return undefined;
};

export const isSource = (path) => extensionOf(path) === "" || formatOf(path, "") !== undefined;
export const isProse = (path) => PROSE_EXTENSIONS.has(extensionOf(path));

const normalizeComment = (text) => text.trim().split(/\s+/).join(" ");

export const commentHash = (text) =>
  createHash("sha256").update(normalizeComment(text)).digest("hex");

const scriptComments = (path, text) => {
  const sourceFile = ts.createSourceFile(
    path,
    text,
    ts.ScriptTarget.Latest,
    true,
    SCRIPT_KINDS[extensionOf(path)],
  );
  const directives = [
    ...sourceFile.referencedFiles,
    ...sourceFile.typeReferenceDirectives,
    ...sourceFile.libReferenceDirectives,
  ];
  const ranges = new Map();
  const visit = (node) => {
    const children = node
      .getChildren(sourceFile)
      .filter(
        (child) =>
          child.kind < ts.SyntaxKind.FirstJSDocNode || child.kind > ts.SyntaxKind.LastJSDocNode,
      );
    if (children.length > 0) {
      for (const child of children) visit(child);
      return;
    }
    if (node.kind === ts.SyntaxKind.JsxText || node.kind === ts.SyntaxKind.JsxTextAllWhiteSpaces) {
      return;
    }
    for (const range of [
      ...(ts.getTrailingCommentRanges(text, node.pos) ?? []),
      ...(ts.getLeadingCommentRanges(text, node.pos) ?? []),
    ]) {
      ranges.set(range.pos, range);
    }
  };
  visit(sourceFile);
  return [...ranges.values()]
    .filter(
      (range) =>
        !(
          REFERENCE_DIRECTIVE.test(text.slice(range.pos, range.end)) &&
          directives.some((d) => d.pos >= range.pos && d.pos < range.end)
        ),
    )
    .sort((a, b) => a.pos - b.pos)
    .map((range) => {
      const raw = text.slice(range.pos, range.end);
      return {
        file: path,
        start: range.pos,
        end: range.end,
        line: sourceFile.getLineAndCharacterOfPosition(range.pos).line + 1,
        text: raw,
        hash: commentHash(raw),
      };
    });
};

const lineEnd = (text, index) => {
  const newline = text.indexOf("\n", index);
  return newline === -1 ? text.length : newline;
};

const heredocDone = (line, { word, tabs }) =>
  (tabs ? line.replace(/^\t+/, "") : line).replace(/\r$/, "") === word;

const SHELL_WORD_BREAK = new Set([" ", "\t", "\n", "\r", ";", "&", "|", "(", ")", "<", ">"]);
const SHELL_HEREDOC = /(-?)[ \t]*(["']?)\\?([\w.@-]+)\2/y;

const shellScan = (text, from) => {
  const ranges = [];
  const heredocs = [];
  const quoted = (start, quote, escapes) => {
    let i = start;
    while (i < text.length && text[i] !== quote) i += escapes && text[i] === "\\" ? 2 : 1;
    return i + 1;
  };
  const double = (start) => {
    let i = start;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === "\\") i += 2;
      else if (text[i] === "$") i = dollar(i + 1);
      else if (text[i] === "`") i = quoted(i + 1, "`", true);
      else i += 1;
    }
    return i + 1;
  };
  const brace = (start) => {
    let i = start;
    let depth = 1;
    while (i < text.length) {
      const c = text[i];
      if (c === "\\") i += 2;
      else if (c === "'") i = quoted(i + 1, "'", false);
      else if (c === '"') i = double(i + 1);
      else if (c === "}" && depth === 1) return i + 1;
      else {
        if (c === "{") depth += 1;
        if (c === "}") depth -= 1;
        i += 1;
      }
    }
    return i;
  };
  const arithmetic = (start) => {
    let i = start;
    let depth = 0;
    while (i < text.length) {
      if (text[i] === "(") depth += 1;
      if (text[i] === ")") depth -= 1;
      i += 1;
      if (depth === 0) return i;
    }
    return i;
  };
  const dollar = (i) => {
    if (text[i] === "'") return quoted(i + 1, "'", true);
    if (text[i] === "{") return brace(i + 1);
    if (text.startsWith("((", i)) return arithmetic(i);
    if (text[i] === "(") return code(i + 1, true);
    return text[i] === "#" ? i + 1 : i;
  };
  const heredocBodies = (start) => {
    let i = start;
    for (const heredoc of heredocs.splice(0)) {
      while (i < text.length) {
        const end = lineEnd(text, i);
        const line = text.slice(i, end);
        i = end + 1;
        if (heredocDone(line, heredoc)) break;
      }
    }
    return i;
  };
  const code = (start, nested) => {
    let i = start;
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === "\\") i += 2;
      else if (c === "'") i = quoted(i + 1, "'", false);
      else if (c === '"') i = double(i + 1);
      else if (c === "`") i = quoted(i + 1, "`", true);
      else if (c === "$") i = dollar(i + 1);
      else if (c === "#" && (i === 0 || SHELL_WORD_BREAK.has(text[i - 1]))) {
        const end = lineEnd(text, i);
        ranges.push([i, end]);
        i = end;
      } else if (text.startsWith("<<<", i)) i += 3;
      else if (text.startsWith("((", i)) i = arithmetic(i);
      else if (text.startsWith("<<", i)) {
        SHELL_HEREDOC.lastIndex = i + 2;
        const match = SHELL_HEREDOC.exec(text);
        if (match) heredocs.push({ word: match[3], tabs: match[1] === "-" });
        i = match ? SHELL_HEREDOC.lastIndex : i + 2;
      } else if (c === "\n") i = heredocBodies(i + 1);
      else if (c === ")" && nested && depth === 0) return i + 1;
      else {
        if (c === "(") depth += 1;
        if (c === ")") depth -= 1;
        i += 1;
      }
    }
    return i;
  };
  code(from, false);
  return { ranges, heredocs };
};

const shellComments = (text) =>
  shellScan(text, text.startsWith("#!") ? lineEnd(text, 0) : 0).ranges;

const joinPieces = (text, pieces) => {
  let body = "";
  const offsets = [];
  for (const [from, to] of pieces) {
    body += text.slice(from, to);
    for (let k = from; k < to; k += 1) offsets.push(k);
  }
  return { body, range: ([from, to]) => [offsets[from], offsets[to - 1] + 1] };
};

const fullLineComments = (text) => {
  const ranges = [];
  for (let start = 0; start < text.length; start = lineEnd(text, start) + 1) {
    const line = text.slice(start, lineEnd(text, start));
    const indent = line.length - line.trimStart().length;
    if (line[indent] === "#") ranges.push([start + indent, start + line.length]);
  }
  return ranges;
};

const DOCKER_RUN = /^\s*RUN\s/i;
const DOCKER_RUN_SCRIPT = /^\s*RUN\s+(?:--\S+\s+)*<</i;

const dockerfileComments = (text) => {
  const ranges = [];
  const skipped = (start) => {
    const line = text.slice(start, lineEnd(text, start));
    const comment = fullLineComments(line);
    for (const [from, to] of comment) ranges.push([start + from, start + to]);
    return comment.length > 0 || line.trim() === "";
  };
  let start = 0;
  while (start < text.length) {
    if (skipped(start)) {
      start = lineEnd(text, start) + 1;
      continue;
    }
    const pieces = [];
    while (start < text.length) {
      const end = lineEnd(text, start);
      const line = text.slice(start, end);
      if (pieces.length > 0 && skipped(start)) {
        start = end + 1;
        continue;
      }
      start = end + 1;
      const continued = /\\\r?$/.test(line);
      pieces.push([end - line.length, continued ? end + 1 : end]);
      if (!continued) break;
    }
    const instruction = joinPieces(text, pieces);
    const scan = shellScan(instruction.body, 0);
    const run = DOCKER_RUN.test(instruction.body);
    if (run) ranges.push(...scan.ranges.map(instruction.range));
    scan.heredocs.forEach((heredoc, index) => {
      const bodyStart = start;
      let bodyEnd = text.length;
      while (start < text.length) {
        const end = lineEnd(text, start);
        const line = text.slice(start, end);
        start = end + 1;
        if (heredocDone(line, heredoc)) {
          bodyEnd = end - line.length;
          break;
        }
      }
      if (index === 0 && run && DOCKER_RUN_SCRIPT.test(instruction.body)) {
        const body = text.slice(bodyStart, bodyEnd);
        ranges.push(...shellComments(body).map(([from, to]) => [from + bodyStart, to + bodyStart]));
      }
    });
  }
  return ranges.sort((x, y) => x[0] - y[0]);
};

const dotenvComments = (text) => {
  const ranges = [];
  let start = 0;
  while (start < text.length) {
    const end = lineEnd(text, start);
    const line = text.slice(start, end);
    const indent = line.length - line.trimStart().length;
    const equals = line.indexOf("=");
    if (line[indent] === "#") ranges.push([start + indent, end]);
    if (line[indent] === "#" || equals === -1) {
      start = end + 1;
      continue;
    }
    let i = start + equals + 1;
    while (text[i] === " " || text[i] === "\t") i += 1;
    const quote = ["'", '"', "\u0060"].includes(text[i]) ? text[i] : undefined;
    if (quote) {
      i += 1;
      while (i < text.length && text[i] !== quote) i += quote === '"' && text[i] === "\\" ? 2 : 1;
      i += 1;
    }
    const stop = lineEnd(text, i);
    const rest = text.slice(quote ? i : start + equals + 1, stop);
    const hash = quote ? rest.indexOf("#") : rest.search(/[ \t]#/) + 1;
    if (hash >= (quote ? 0 : 1)) ranges.push([stop - rest.length + hash, stop]);
    start = stop + 1;
  }
  return ranges;
};

const tomlString = (text, start, close, escapes) => {
  let i = start;
  while (i < text.length && !text.startsWith(close, i)) i += escapes && text[i] === "\\" ? 2 : 1;
  while (close.length === 3 && text[i + 3] === close[0]) i += 1;
  return i + close.length;
};

const tomlComments = (text) => {
  const ranges = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "#") {
      ranges.push([i, lineEnd(text, i)]);
      i = lineEnd(text, i);
    } else if (text.startsWith('"""', i)) i = tomlString(text, i + 3, '"""', true);
    else if (text.startsWith("'''", i)) i = tomlString(text, i + 3, "'''", false);
    else if (text[i] === '"') i = tomlString(text, i + 1, '"', true);
    else if (text[i] === "'") i = tomlString(text, i + 1, "'", false);
    else i += 1;
  }
  return ranges;
};

const yamlQuoted = (text, start, quote) => {
  let i = start;
  while (i < text.length) {
    if (quote === '"' && text[i] === "\\") i += 2;
    else if (text[i] === quote && quote === "'" && text[i + 1] === "'") i += 2;
    else if (text[i] === quote) return i + 1;
    else i += 1;
  }
  return i;
};

const YAML_BLOCK_HEADER = /[|>]([1-9]?)[+-]?([1-9]?)(?=\s|$)/y;

const yamlBlockEnd = (text, start, block) => {
  let indent = block.indent;
  let i = start;
  while (i < text.length) {
    const line = text.slice(i, lineEnd(text, i));
    const lead = line.length - line.trimStart().length;
    if (line.trim() !== "") {
      if (indent === undefined && lead <= block.parent) break;
      indent ??= lead;
      if (lead < indent) break;
    }
    i = lineEnd(text, i) + 1;
  }
  return { end: Math.min(i, text.length), indent: indent ?? 0 };
};

const runBlockComments = (text, start, end, indent) => {
  const pieces = [];
  for (let i = start; i < end; i = lineEnd(text, i) + 1) {
    const stop = Math.min(lineEnd(text, i) + 1, end);
    pieces.push([Math.min(i + indent, stop), stop]);
  }
  const block = joinPieces(text, pieces);
  return shellComments(block.body).map(block.range);
};

const yamlComments = (text, workflow) => {
  const ranges = [];
  let i = 0;
  let lineStart = 0;
  let scalarStart = true;
  let flow = 0;
  let block;
  while (i < text.length) {
    const c = text[i];
    if (c === "\n") {
      i += 1;
      lineStart = i;
      if (flow === 0) scalarStart = true;
      if (block === undefined) continue;
      const { end, indent } = yamlBlockEnd(text, i, block);
      if (block.run) ranges.push(...runBlockComments(text, i, end, indent));
      block = undefined;
      i = end;
      lineStart = end;
    } else if (c === "#" && (i === lineStart || text[i - 1] === " " || text[i - 1] === "\t")) {
      ranges.push([i, lineEnd(text, i)]);
      i = lineEnd(text, i);
    } else if (c === " " || c === "\t" || c === "\r") i += 1;
    else if (scalarStart && (c === "'" || c === '"')) {
      i = yamlQuoted(text, i + 1, c);
      scalarStart = false;
    } else if (scalarStart && (c === "!" || c === "&")) {
      while (i < text.length && !/\s/.test(text[i])) i += 1;
    } else if (scalarStart && (c === "[" || c === "{")) {
      flow += 1;
      i += 1;
    } else if (flow > 0 && (c === "]" || c === "}")) {
      flow -= 1;
      scalarStart = false;
      i += 1;
    } else if (flow > 0 && c === ",") {
      scalarStart = true;
      i += 1;
    } else if (
      ((scalarStart && (c === "-" || c === "?")) || c === ":") &&
      /\s/.test(text[i + 1] ?? " ")
    ) {
      scalarStart = true;
      i += 1;
    } else {
      YAML_BLOCK_HEADER.lastIndex = i;
      const header = scalarStart && flow === 0 ? YAML_BLOCK_HEADER.exec(text) : null;
      if (header) {
        const prefix = text.slice(lineStart, i);
        const parent = prefix.trimEnd().endsWith("-")
          ? prefix.lastIndexOf("-")
          : /^[ -]*/.exec(prefix)[0].length;
        const explicit = Number(header[1] || header[2]);
        block = {
          parent,
          indent: explicit ? parent + explicit : undefined,
          run: workflow && /^[ -]*run:[ \t]*$/.test(prefix),
        };
        i = YAML_BLOCK_HEADER.lastIndex;
      } else i += 1;
      scalarStart = false;
    }
  }
  return ranges.sort((a, b) => a[0] - b[0]);
};

export const extractComments = (path, text) => {
  const format = formatOf(path, text);
  if (format === "script") return scriptComments(path, text);
  const ranges =
    format === "yaml"
      ? yamlComments(text, RUN_BLOCK_FILES.test(path))
      : format === "toml"
        ? tomlComments(text)
        : format === "shell"
          ? shellComments(text)
          : format === "dockerfile"
            ? dockerfileComments(text)
            : format === "dotenv"
              ? dotenvComments(text)
              : format === "ignore"
                ? fullLineComments(text)
                : [];
  return ranges.map(([start, end]) => {
    const raw = text.slice(start, end);
    return {
      file: path,
      start,
      end,
      line: text.slice(0, start).split("\n").length,
      text: raw,
      hash: commentHash(raw),
    };
  });
};

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const isFilled = (value) => typeof value === "string" && value.trim() !== "";

const isDate = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value;

const entryId = (entry) =>
  isObject(entry) && entry.kind === "comment"
    ? `comment ${entry.file} ${entry.sha256}`
    : `file ${isObject(entry) ? entry.path : entry}`;

const stable = (value) =>
  Array.isArray(value)
    ? `[${value.map(stable).join(",")}]`
    : isObject(value)
      ? `{${Object.keys(value)
          .sort()
          .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
          .join(",")}}`
      : JSON.stringify(value);

const entryProblems = (entry) => {
  if (!isObject(entry)) return ["is not an object"];
  const fields = ENTRY_FIELDS[entry.kind];
  if (!fields)
    return [`has unknown kind ${JSON.stringify(entry.kind)} (expected "comment" or "file")`];
  const problems = [];
  for (const field of fields) {
    if (field !== "approval" && !isFilled(entry[field])) problems.push(`is missing ${field}`);
  }
  for (const field of Object.keys(entry)) {
    if (!fields.includes(field)) problems.push(`has unknown field ${field}`);
  }
  if (entry.kind === "comment") {
    if (isFilled(entry.file) && !isSource(entry.file)) {
      problems.push(`names ${entry.file}, which is not a checked source file`);
    }
    if (isFilled(entry.sha256) && !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      problems.push("has a sha256 that is not 64 lowercase hex characters");
    }
  }
  if (entry.kind === "file" && isFilled(entry.path)) {
    if (/[*?[\]{}]/.test(entry.path)) problems.push("uses a glob; name one exact path");
    if (
      entry.path.startsWith("/") ||
      entry.path.split("/").some((part) => part === "." || part === "..")
    ) {
      problems.push("needs a path relative to the repository root");
    }
    if (!isProse(entry.path)) problems.push(`names ${entry.path}, which is not a prose file`);
  }
  if (isFilled(entry.category) && !(entry.category in CATEGORIES)) {
    problems.push(`has unknown category ${entry.category}`);
  }
  if (isFilled(entry.expires) && !isDate(entry.expires)) {
    problems.push("needs expires as a YYYY-MM-DD date");
  }
  if (!isObject(entry.approval)) {
    problems.push("is missing approval");
    return problems;
  }
  for (const field of APPROVAL_FIELDS) {
    if (!isFilled(entry.approval[field])) problems.push(`is missing approval.${field}`);
  }
  for (const field of Object.keys(entry.approval)) {
    if (!APPROVAL_FIELDS.includes(field) && !OPTIONAL_APPROVAL_FIELDS.includes(field)) {
      problems.push(`has unknown field approval.${field}`);
    }
  }
  if (isFilled(entry.approval.at) && !isDate(entry.approval.at)) {
    problems.push("needs approval.at as a YYYY-MM-DD date");
  }
  if ("signature" in entry.approval && !isFilled(entry.approval.signature)) {
    problems.push("has an empty approval.signature");
  }
  return problems;
};

export const parseAuthorizations = (text) => {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return {
      entries: [],
      raw: [],
      errors: [`${AUTHORIZATIONS_PATH} is not valid JSON: ${error.message}`],
    };
  }
  if (!isObject(data) || !Array.isArray(data.entries) || Object.keys(data).length !== 1) {
    return {
      entries: [],
      raw: [],
      errors: [
        `${AUTHORIZATIONS_PATH} must be an object with one field, entries, holding an array`,
      ],
    };
  }
  const errors = [];
  const entries = [];
  const seen = new Set();
  data.entries.forEach((entry, index) => {
    const problems = entryProblems(entry);
    const label = `${AUTHORIZATIONS_PATH} entry ${index + 1} (${entryId(entry)})`;
    for (const problem of problems) errors.push(`${label} ${problem}`);
    if (problems.length > 0) return;
    if (seen.has(entryId(entry))) {
      errors.push(`${label} duplicates an earlier entry`);
      return;
    }
    seen.add(entryId(entry));
    entries.push(entry);
  });
  return { entries, raw: data.entries, errors };
};

const bump = (counts, key) => counts.set(key, (counts.get(key) ?? 0) + 1);

const take = (counts, key) => {
  const count = counts.get(key) ?? 0;
  if (count === 0) return false;
  counts.set(key, count - 1);
  return true;
};

export const evaluate = ({ base, head, today }) => {
  const parsed =
    head.authorizations === null
      ? {
          entries: [],
          raw: [],
          errors: [`${AUTHORIZATIONS_PATH} is missing; it must exist, even with no entries`],
        }
      : parseAuthorizations(head.authorizations);
  const errors = [...parsed.errors];
  const used = new Set();
  const pending = [];

  const remaining = new Map();
  const remainingInFile = new Map();
  for (const [path, text] of base.sources) {
    for (const comment of extractComments(path, text)) {
      bump(remaining, comment.hash);
      bump(remainingInFile, `${path}\0${comment.hash}`);
    }
  }

  const commentEntries = new Map(
    parsed.entries
      .filter((entry) => entry.kind === "comment")
      .map((entry) => [`${entry.file}\0${entry.sha256}`, entry]),
  );
  const headComments = [...head.sources]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([path, text]) => extractComments(path, text));
  const unmatched = [];
  for (const comment of headComments) {
    const key = `${comment.file}\0${comment.hash}`;
    const entry = commentEntries.get(key);
    if (entry && !used.has(entry)) {
      used.add(entry);
    } else if (take(remainingInFile, key)) {
      take(remaining, comment.hash);
    } else {
      unmatched.push(comment);
    }
  }
  const comments = unmatched.filter((comment) => !take(remaining, comment.hash));

  const fileEntries = new Map(
    parsed.entries.filter((entry) => entry.kind === "file").map((entry) => [entry.path, entry]),
  );
  const renamed = new Map();
  for (const [path, blob] of base.prose) if (!head.prose.has(path)) bump(renamed, blob);
  const files = [];
  for (const [path, blob] of [...head.prose].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const entry = fileEntries.get(path);
    if (entry) used.add(entry);
    else if (!base.prose.has(path) && !take(renamed, blob)) files.push(path);
  }

  for (const entry of parsed.entries) {
    if (entry.expires < today) {
      errors.push(
        `${AUTHORIZATIONS_PATH}: ${entryId(entry)} expired on ${entry.expires}; renew it with a new approval or remove it`,
      );
    }
    if (used.has(entry)) continue;
    if (entry.kind === "file" && !base.prose.has(entry.path)) {
      pending.push(entry);
      continue;
    }
    errors.push(
      entry.kind === "file"
        ? `${AUTHORIZATIONS_PATH}: ${entryId(entry)} matches nothing; the file is gone, so remove the entry`
        : `${AUTHORIZATIONS_PATH}: ${entryId(entry)} matches nothing; no comment in ${entry.file} has that exact text, so remove or replace the entry`,
    );
  }

  const baseRaw =
    base.authorizations === null
      ? new Map()
      : new Map(
          parseAuthorizations(base.authorizations).raw.map((entry) => [
            entryId(entry),
            stable(entry),
          ]),
        );
  const changes = [];
  for (const entry of parsed.raw) {
    const before = baseRaw.get(entryId(entry));
    if (before === undefined) changes.push({ change: "ADDED", entry });
    else if (before !== stable(entry)) changes.push({ change: "CHANGED", entry });
  }

  return { comments, files, errors, pending, changes, headCommentCount: headComments.length };
};

const git = (args, input) =>
  execFileSync("git", args, { input, maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "pipe"] });

const readBlobs = (ids) => {
  if (ids.length === 0) return [];
  const output = git(["cat-file", "--batch"], `${ids.join("\n")}\n`);
  const blobs = [];
  let offset = 0;
  for (const id of ids) {
    const newline = output.indexOf(10, offset);
    const size = Number(output.subarray(offset, newline).toString().split(" ")[2]);
    if (!Number.isInteger(size)) throw new Error(`git cat-file could not read ${id}`);
    blobs.push(output.subarray(newline + 1, newline + 1 + size));
    offset = newline + 1 + size + 1;
  }
  return blobs;
};

const resolveLink = (path, targets, files) => {
  let pending = path.split("/");
  let resolved = [];
  let hops = 0;
  while (pending.length > 0) {
    const current = [...resolved, pending[0]].join("/");
    pending = pending.slice(1);
    if (!targets.has(current)) {
      resolved = current.split("/");
      continue;
    }
    hops += 1;
    const target = targets.get(current);
    if (hops > 40 || posix.isAbsolute(target)) return undefined;
    const next = posix.normalize(posix.join(posix.dirname(current), target));
    if (next === ".." || next.startsWith("../")) return undefined;
    pending = [...next.split("/").filter((part) => part !== "." && part !== ""), ...pending];
    resolved = [];
  }
  const file = resolved.join("/");
  return files.has(file) ? file : undefined;
};

const readBase = (commit) => {
  const sources = new Map();
  const prose = new Map();
  let authorizations = null;
  const files = new Map();
  const links = [];
  for (const line of git(["ls-tree", "-r", "-z", commit]).toString().split("\0")) {
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const [mode, type, id] = line.slice(0, tab).split(" ");
    const path = line.slice(tab + 1);
    if (type !== "blob") continue;
    if (isProse(path)) prose.set(path, id);
    if (mode === "120000") links.push([path, id]);
    else files.set(path, id);
  }
  const targets = new Map(
    readBlobs(links.map(([, id]) => id)).map((target, index) => [
      links[index][0],
      target.toString("utf8"),
    ]),
  );
  const wanted = [...files.keys(), ...targets.keys()]
    .filter((path) => isSource(path) || path === AUTHORIZATIONS_PATH)
    .flatMap((path) => {
      const resolved = resolveLink(path, targets, files);
      return resolved === undefined ? [] : [[path, files.get(resolved)]];
    });
  const blobs = readBlobs(wanted.map(([, id]) => id));
  wanted.forEach(([path], index) => {
    const text = blobs[index].toString("utf8");
    if (path === AUTHORIZATIONS_PATH) authorizations = text;
    else sources.set(path, text);
  });
  return { sources, prose, authorizations };
};

const readHead = () => {
  const sources = new Map();
  const prose = new Map();
  const files = new Set();
  const targets = new Map();
  const paths = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
    .toString()
    .split("\0");
  for (const path of new Set(paths)) {
    const stat = path ? lstatSync(path, { throwIfNoEntry: false }) : undefined;
    if (stat?.isSymbolicLink()) targets.set(path, readlinkSync(path));
    else if (stat?.isFile()) files.add(path);
    else continue;
    if (isProse(path)) {
      const content = targets.has(path) ? Buffer.from(targets.get(path)) : readFileSync(path);
      prose.set(
        path,
        createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex"),
      );
    }
  }
  for (const path of [...files, ...targets.keys()]) {
    const resolved = isSource(path) ? resolveLink(path, targets, files) : undefined;
    if (resolved !== undefined) sources.set(path, readFileSync(resolved, "utf8"));
  }
  const authorizations = existsSync(AUTHORIZATIONS_PATH)
    ? readFileSync(AUTHORIZATIONS_PATH, "utf8")
    : null;
  return { sources, prose, authorizations };
};

const annotate = (text) =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

const describeEntry = (entry) =>
  isObject(entry)
    ? `${entryId(entry)} category=${entry.category} expires=${entry.expires} approved-by=${entry.approval?.by} approved-at=${entry.approval?.at}${entry.approval?.signature ? " signed" : " unsigned"} reason=${JSON.stringify(entry.reason)}`
    : JSON.stringify(entry);

const quote = (text) => {
  const lines = text.split("\n");
  const shown = lines.slice(0, 8).map((line) => `    ${line.trimEnd()}`);
  if (lines.length > 8) shown.push(`    (${lines.length - 8} more lines)`);
  return shown.join("\n");
};

export const report = (result, { github = false } = {}) => {
  const out = [];
  for (const { change, entry } of result.changes) {
    out.push(`AUTHORIZATION ENTRY ${change}: ${describeEntry(entry)}`);
    if (github)
      out.push(
        `::warning title=Authorization entry ${change.toLowerCase()}::${annotate(describeEntry(entry))}`,
      );
  }
  for (const entry of result.pending) {
    out.push(`Authorization waiting for its file: ${entryId(entry)} (expires ${entry.expires})`);
  }
  for (const comment of result.comments) {
    out.push(
      `${comment.file}:${comment.line}: new comment (sha256 ${comment.hash})`,
      quote(comment.text),
    );
    if (github) {
      out.push(
        `::error file=${comment.file},line=${comment.line},title=New comment::${annotate(comment.text)}`,
      );
    }
  }
  for (const path of result.files) {
    out.push(`${path}: new prose file`);
    if (github) out.push(`::error file=${path},title=New prose file::${annotate(path)}`);
  }
  for (const error of result.errors) {
    out.push(error);
    if (github) out.push(`::error title=Authorization entry::${annotate(error)}`);
  }
  const ok =
    result.comments.length === 0 && result.files.length === 0 && result.errors.length === 0;
  if (ok) {
    out.push(
      `No new comments or prose files (${result.headCommentCount} comments at head, all on the base or authorized).`,
    );
    return { ok, text: out.join("\n") };
  }
  if (result.comments.length > 0 || result.files.length > 0) {
    out.push(
      "",
      `Found ${result.comments.length} new comment(s) and ${result.files.length} new prose file(s).`,
      "Comments and stray documents are where a workaround gets justified instead of fixed, so new ones are not accepted. For each one, take one of these ways out:",
      "  1. Remove it and fix the cause.",
      "  2. State the constraint in the code itself: a name, a type, a test or a lint rule.",
      "  3. Explain the change in the pull request description instead.",
      `An exception needs an authorization entry in ${AUTHORIZATIONS_PATH}, approved by someone other than the author, because an author cannot grant an exception to themselves.`,
    );
  }
  out.push(
    "",
    `An entry in ${AUTHORIZATIONS_PATH} is {"kind": "comment", "file", "sha256"} or {"kind": "file", "path"} (one exact path), plus "category", "reason", "expires" (YYYY-MM-DD) and "approval": {"by", "at"} with an optional "signature".`,
    `Categories: ${Object.entries(CATEGORIES)
      .map(([key, text]) => `${key} (${text})`)
      .join("; ")}.`,
    "Existing comments are compared with the merge base by exact text, ignoring whitespace, so moving code or renaming a source file passes, while rewording or copying a comment counts as new. A prose file passes a rename only when its content is unchanged.",
  );
  return { ok, text: out.join("\n") };
};

const main = () => {
  process.chdir(git(["rev-parse", "--show-toplevel"]).toString().trim());
  const flag = process.argv.findIndex((arg) => arg === "--base" || arg.startsWith("--base="));
  const baseRef =
    flag === -1
      ? "origin/main"
      : process.argv[flag].startsWith("--base=")
        ? process.argv[flag].slice("--base=".length)
        : process.argv[flag + 1];
  if (!baseRef) {
    console.error(
      "Usage: node scripts/check-comments.mjs [--base <ref>], where <ref> defaults to origin/main.",
    );
    process.exit(2);
  }
  let mergeBase;
  try {
    mergeBase = git(["merge-base", baseRef, "HEAD"]).toString().trim();
  } catch {
    console.error(
      `Cannot find the merge base of ${baseRef} and HEAD. Fetch the base with its history (git fetch origin main) or pass --base <ref>.`,
    );
    process.exit(2);
  }
  console.log(
    `Comparing the working tree with ${baseRef} at merge base ${mergeBase.slice(0, 12)}.`,
  );
  const result = evaluate({
    base: readBase(mergeBase),
    head: readHead(),
    today: new Date().toISOString().slice(0, 10),
  });
  const { ok, text } = report(result, { github: process.env.GITHUB_ACTIONS === "true" });
  if (ok) {
    console.log(text);
    return;
  }
  console.error(text);
  process.exit(1);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
