import { execFileSync } from "node:child_process";
import console from "node:console";
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { extractComments, isSource } from "./check-comments.mjs";

export const PRAGMA =
  /^(?:\/\/|\/\*)\s*(?:[#@]__(?:PURE|NO_SIDE_EFFECTS)__|!|\/\s*<reference|#\s*source(?:Mapping)?URL|@vite-ignore|v8\s|node:coverage|biome-ignore|eslint|@ts-|prettier-ignore|global\s|globals\s|@vitest-environment|@jest-environment|istanbul\s|c8\s|webpack|@jsx|@license|@preserve)/;

const KINDS = {
  line: (text) => text.startsWith("//"),
  block: (text) => text.startsWith("/*") && (!text.startsWith("/**") || text === "/**/"),
  doc: (text) => text.startsWith("/**") && text !== "/**/",
};

const tidy = (text, at) => {
  const prevStart = at === 0 ? 0 : text.lastIndexOf("\n", at - 2) + 1;
  const prev = at === 0 ? null : text.slice(prevStart, at - 1);
  const nextEnd = text.indexOf("\n", at);
  const next = text.slice(at, nextEnd === -1 ? text.length : nextEnd);
  if (
    nextEnd !== -1 &&
    next.trim() === "" &&
    (prev === null || prev.trim() === "" || /[{([]$/.test(prev.trim()))
  ) {
    return text.slice(0, at) + text.slice(nextEnd + 1);
  }
  if (prev !== null && prev.trim() === "" && /^[})\]]/.test(next.trim())) {
    return text.slice(0, prevStart) + text.slice(at);
  }
  return text;
};

const cut = (text, start, end) => {
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const newline = text.indexOf("\n", end);
  const lineEnd = newline === -1 ? text.length : newline;
  const before = text.slice(lineStart, start);
  const after = text.slice(end, lineEnd);
  if (before.trim() === "" && after.trim() === "") {
    return tidy(
      text.slice(0, lineStart) + text.slice(newline === -1 ? lineEnd : newline + 1),
      lineStart,
    );
  }
  if (after.trim() === "") return text.slice(0, lineStart) + before.trimEnd() + text.slice(lineEnd);
  const left = text.slice(0, start);
  const right = text.slice(end);
  if (before.trim() === "") return left + right.replace(/^[ \t]+/, "");
  if (text.slice(start, end).includes("\n")) {
    return `${left.replace(/[ \t]+$/, "")}\n${before.match(/^[ \t]*/)[0]}${right.replace(/^[ \t]+/, "")}`;
  }
  const trimmedLeft = left.replace(/[ \t]+$/, "");
  const trimmedRight = right.replace(/^[ \t]+/, "");
  const merges = (a, b) =>
    (/[\p{ID_Continue}$]/u.test(a) && /[\p{ID_Continue}$]/u.test(b)) ||
    (a === "." && /\d/.test(b)) ||
    (/[\p{ID_Continue}$]/u.test(a) && /^\.\d/.test(trimmedRight)) ||
    (/[-+*/%<>=!&|^?:.]/.test(a) && /[-+*/%<>=!&|^?:.]/.test(b));
  const spaced =
    (/[ \t]$/.test(left) && /^[ \t]/.test(right)) ||
    merges(trimmedLeft.at(-1) ?? "", trimmedRight[0] ?? "");
  return trimmedLeft + (spaced ? " " : "") + trimmedRight;
};

export const removeComments = (path, text, shouldRemove) => {
  const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const holders = [];
  const visit = (node) => {
    if (ts.isJsxExpression(node) && !node.expression)
      holders.push([node.getStart(sourceFile), node.end]);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  const comments = extractComments(path, text);
  const inside = ([start, end], comment) => start <= comment.start && comment.end <= end;
  const ranges = new Map();
  for (const comment of comments.filter(shouldRemove)) {
    const holder = holders.find(
      (range) =>
        inside(range, comment) &&
        comments.filter((other) => inside(range, other)).every(shouldRemove),
    );
    const [start, end] = holder ?? [comment.start, comment.end];
    ranges.set(start, end);
  }
  return [...ranges]
    .sort(([a], [b]) => b - a)
    .reduce((current, [start, end]) => cut(current, start, end), text);
};

const transpile = (path, text) =>
  ts.transpileModule(text, {
    fileName: path,
    compilerOptions: {
      removeComments: true,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;

const tokens = (path, text) => {
  const sourceFile = ts.createSourceFile(
    path.replace(/\.[cm]?tsx?$/, ".js"),
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const leaves = [];
  const visit = (node) => {
    const children = node.getChildren(sourceFile);
    if (children.length === 0) leaves.push(node.getText(sourceFile));
    for (const child of children) visit(child);
  };
  visit(sourceFile);
  return leaves.join("\0");
};

const git = (args) => execFileSync("git", args, { maxBuffer: 1 << 30 }).toString();

const verify = (ref) => {
  const changed = git(["diff", "--name-only", "--diff-filter=M", ref, "--"])
    .trim()
    .split("\n")
    .filter(isSource);
  const results = changed.map((path) => {
    const before = transpile(path, git(["show", `${ref}:${path}`]));
    const after = transpile(path, readFileSync(path, "utf8"));
    return { path, bytes: before === after, tokens: tokens(path, before) === tokens(path, after) };
  });
  const same = results.filter((result) => result.bytes).length;
  const layout = results.filter((result) => !result.bytes && result.tokens);
  const differ = results.filter((result) => !result.tokens);
  console.log(
    `Compiled with comments stripped: ${same} of ${changed.length} changed source files are byte-identical, ${layout.length} differ only in emitted whitespace with identical tokens, ${differ.length} differ.`,
  );
  for (const { path } of layout) console.log(`whitespace only: ${path}`);
  for (const { path } of differ) console.log(`differs: ${path}`);
  if (differ.length > 0) process.exit(1);
};

const main = () => {
  process.chdir(git(["rev-parse", "--show-toplevel"]).trim());
  const args = process.argv.slice(2);
  const values = (flag) => args.flatMap((arg, index) => (args[index - 1] === flag ? [arg] : []));
  const [ref] = values("--verify");
  if (ref) return verify(ref);
  const kinds = (values("--kinds")[0] ?? "").split(",").filter(Boolean);
  const paths = args.filter(
    (arg, index) => !arg.startsWith("--") && !args[index - 1]?.startsWith("--"),
  );
  if (kinds.length === 0 || kinds.some((kind) => !(kind in KINDS)) || paths.length === 0) {
    console.error(
      "Usage: node scripts/remove-comments.mjs --kinds line,block,doc [--keep file:line] [--exclude path] <path>...\n       node scripts/remove-comments.mjs --verify <ref>",
    );
    process.exit(2);
  }
  const keep = new Set(values("--keep"));
  const excluded = values("--exclude");
  const files = git(["ls-files"])
    .trim()
    .split("\n")
    .filter(
      (path) =>
        isSource(path) &&
        paths.some((prefix) => path === prefix || path.startsWith(prefix.replace(/\/?$/, "/"))) &&
        !excluded.some((prefix) => path === prefix || path.startsWith(prefix.replace(/\/?$/, "/"))),
    );
  let removed = 0;
  for (const path of files) {
    const text = readFileSync(path, "utf8");
    const shouldRemove = (comment) =>
      kinds.some((kind) => KINDS[kind](comment.text)) &&
      !PRAGMA.test(comment.text) &&
      !keep.has(`${path}:${comment.line}`);
    const count = extractComments(path, text).filter(shouldRemove).length;
    if (count === 0) continue;
    writeFileSync(path, removeComments(path, text, shouldRemove));
    removed += count;
  }
  console.log(`Removed ${removed} comments from ${files.length} files.`);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
