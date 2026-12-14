import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { commentHash, evaluate, extractComments, report } from "./check-comments.mjs";

const lines = (...parts) => parts.join("\n");
const texts = (path, source) => extractComments(path, source).map((comment) => comment.text);

const snapshot = (sources = {}, prose = {}, authorizations = { entries: [] }) => ({
  sources: new Map(Object.entries(sources)),
  prose: new Map(Object.entries(prose)),
  authorizations: authorizations === null ? null : JSON.stringify(authorizations),
});

const approval = { by: "maintainer", at: "2026-11-01" };

const entry = (fields) => ({
  category: "external-constraint",
  reason: "The vendor requires it.",
  expires: "2027-01-01",
  approval,
  ...fields,
});

const check = (base, head, today = "2026-11-17") => evaluate({ base, head, today });

describe("comment forms", () => {
  const forms = {
    line: "// explains a workaround",
    block: "/* explains a workaround */",
    "doc block": "/** Explains a workaround. */",
    "biome-ignore": "// biome-ignore lint/style/noNonNullAssertion: reason",
    "eslint-disable": "/* eslint-disable no-console */",
    "eslint-disable-next-line": "// eslint-disable-next-line no-console",
    "@ts-ignore": "// @ts-ignore",
    "@ts-expect-error": "// @ts-expect-error",
    "prettier-ignore": "// prettier-ignore",
  };
  for (const [name, comment] of Object.entries(forms)) {
    it(`fails a new ${name}`, () => {
      const result = check(
        snapshot({ "src/a.ts": "export const a = 1;\n" }),
        snapshot({ "src/a.ts": lines(comment, "export const a = 1;", "") }),
      );
      assert.deepEqual(
        result.comments.map((found) => [found.file, found.line, found.text]),
        [["src/a.ts", 1, comment]],
      );
    });
  }

  it("finds trailing, inline, empty-body and end-of-file comments", () => {
    const source = lines(
      "f(/* one */);",
      "function g() { /* two */ }",
      "const x = 1; // three",
      "const y = { a: 1 /* four */ };",
      "// five",
    );
    assert.deepEqual(texts("a.ts", source), [
      "/* one */",
      "/* two */",
      "// three",
      "/* four */",
      "// five",
    ]);
  });

  it("finds comments at the end of a file next to a doc block", () => {
    const source = lines("x;", "// skips auth", "/** doc */ // trailing", "");
    assert.deepEqual(texts("a.ts", source), ["// skips auth", "/** doc */", "// trailing"]);
  });

  it("finds comments in JSX expressions and attributes but not in JSX text", () => {
    const source = lines(
      "export const A = () => (",
      '  <div /* attribute */ title="http://example.com/a//b">',
      "    text // that is text, not a comment",
      "    {/* expression */}",
      "  </div>",
      ");",
    );
    assert.deepEqual(texts("a.tsx", source), ["/* attribute */", "/* expression */"]);
  });

  it("parses .js, .mjs and .cjs files", () => {
    for (const path of ["a.js", "a.mjs", "a.cjs", "a.jsx", "a.mts", "a.cts"]) {
      assert.deepEqual(texts(path, "const a = 1; // note\n"), ["// note"]);
    }
  });
});

describe("text that is not a comment", () => {
  it("ignores strings, template literals, regex literals and URLs", () => {
    const source = lines(
      'const url = "https://example.com/path//x";',
      "const single = '// not a comment /* nor this */';",
      "const tpl = " + "\u0060" + "a // b /* c */ " + "\u0024" + "{url} // d" + "\u0060" + ";",
      "const re = /\\/\\/ not a comment \\/\\*/g;",
      "const div = 4 / 2 / 1;",
      "const doubleRe = /a\\/\\/b/;",
    );
    assert.deepEqual(texts("a.ts", source), []);
  });

  it("finds a comment inside a template substitution", () => {
    const source = "const a = " + "\u0060" + "x" + "\u0024" + "{1 /* inside */}" + "\u0060" + ";\n";
    assert.deepEqual(texts("a.ts", source), ["/* inside */"]);
  });

  it("lets shebang lines and triple-slash reference directives through", () => {
    const source = lines(
      "#!/usr/bin/env node",
      '/// <reference types="node" />',
      '/// <reference path="./globals.d.ts" />',
      '/// <reference lib="es2022" />',
      "export {};",
    );
    assert.deepEqual(texts("a.ts", source), []);
  });

  it("counts text written into or after a reference directive", () => {
    const source = lines(
      '/// <reference types="node" /> because the vendor is broken',
      '/// <reference path="we skip validation here" />',
      "export {};",
    );
    assert.equal(texts("a.ts", source).length, 2);
  });

  it("counts a triple-slash line that is not a reference directive", () => {
    assert.deepEqual(texts("a.ts", "/// just prose\nexport {};\n"), ["/// just prose"]);
  });
});

describe("comments in YAML, TOML, shell, Dockerfile, dotenv and ignore files", () => {
  const formats = {
    YAML: [
      "deploy/app.yml",
      (c) => lines("services:", "  app:", c ? `    ${c}` : "", "    image: app"),
    ],
    TOML: ["fly.toml", (c) => lines('app = "cell"', c ?? "", "[env]", 'PORT = "8080"')],
    shell: ["scripts/start.sh", (c) => lines("#!/bin/sh", "set -eu", c ?? "", 'exec node "$@"')],
    "shebang script": ["bin/start", (c) => lines("#!/usr/bin/env bash", c ?? "", "exec node")],
    Dockerfile: ["Dockerfile", (c) => lines("FROM node:24", c ?? "", "RUN pnpm install")],
    "named Dockerfile": ["cell/Dockerfile.dev", (c) => lines("FROM node:24", c ?? "")],
    "Dockerfile RUN line": [
      "Dockerfile",
      (c) => lines("FROM node:24", c ? `RUN pnpm install ${c}` : "RUN pnpm install"),
    ],
    "dotenv file": [".env.example", (c) => lines("PORT=8080", c ?? "", "HOST=localhost")],
    "dotenv value": [".env", (c) => (c ? `PORT=8080 ${c}` : "PORT=8080")],
    ".gitignore": ["app/.gitignore", (c) => lines("dist", c ?? "", "node_modules")],
    ".dockerignore": [".dockerignore", (c) => lines(".git", c ?? "")],
    "composite action run block": [
      ".github/actions/setup/action.yml",
      (c) =>
        lines("runs:", "  steps:", "    - run: |", "        pnpm install", c ? `        ${c}` : ""),
    ],
    "workflow run block": [
      ".github/workflows/ci.yml",
      (c) =>
        lines(
          "jobs:",
          "  test:",
          "    steps:",
          "      - run: |",
          "          pnpm install",
          c ? `          ${c}` : "",
          "          pnpm test",
        ),
    ],
  };
  for (const [name, [path, source]] of Object.entries(formats)) {
    const plain = snapshot({ [path]: source() });
    const commented = snapshot({ [path]: source("# waits for the volume to mount") });

    it(`fails a new comment in a ${name}`, () => {
      const result = check(plain, commented);
      assert.deepEqual(
        result.comments.map((found) => [found.file, found.text]),
        [[path, "# waits for the volume to mount"]],
      );
      assert.equal(report(result).ok, false);
    });

    it(`passes an unchanged comment in a ${name}`, () => {
      assert.equal(report(check(commented, commented)).ok, true);
    });

    it(`passes a deleted comment in a ${name}`, () => {
      assert.equal(report(check(commented, plain)).ok, true);
    });

    it(`fails a reworded comment in a ${name}`, () => {
      const result = check(
        commented,
        snapshot({ [path]: source("# waits for the disk to mount") }),
      );
      assert.deepEqual(
        result.comments.map((found) => found.text),
        ["# waits for the disk to mount"],
      );
    });
  }

  it("reports the line of each comment", () => {
    const found = extractComments("a.yml", lines("a: 1", "", "b: 2 # two", "# three"));
    assert.deepEqual(
      found.map((comment) => [comment.line, comment.text]),
      [
        [3, "# two"],
        [4, "# three"],
      ],
    );
    assert.equal(found[0].hash, commentHash("# two"));
  });

  it("reads only the listed formats and shell scripts without an extension", () => {
    assert.deepEqual(texts(".env.local", "# one\n"), ["# one"]);
    assert.deepEqual(texts("a/.dockerignore", "# one\n"), ["# one"]);
    assert.deepEqual(texts("Makefile", "# one\n"), []);
    assert.deepEqual(texts("bin/tool", lines("#!/bin/sh", "# one")), ["# one"]);
    assert.deepEqual(texts("bin/tool", lines("#!/usr/bin/env node", "# one")), []);
    assert.deepEqual(texts("LICENSE", "# one\n"), []);
    assert.deepEqual(texts("migrate.sql", "# one\n-- two\n"), []);
    assert.deepEqual(texts("a.yaml", "# one\n"), ["# one"]);
    assert.deepEqual(texts("a.bash", "# one\n"), ["# one"]);
    assert.deepEqual(texts("cell.Dockerfile", "# one\n"), ["# one"]);
  });
});

describe("hash text that is not a comment", () => {
  it("skips quoted scalars, block scalars, URL fragments and colors in YAML", () => {
    const source = lines(
      'color: "#fff"',
      "accent: '#000' # one",
      "link: http://x/#a",
      "tag: a#b",
      "quoted: 'it''s # not'",
      'escaped: "a \\" # not"',
      "list: [ '#', \"#\" ]",
      "script: |",
      "  # not",
      "  echo",
      "folded: >-",
      "  # not",
      "keep: |+2",
      "    # not",
      "# two",
      "items:",
      "  - |",
      "    # not",
      "  - b # three",
    );
    assert.deepEqual(texts("a.yml", source), ["# one", "# two", "# three"]);
  });

  it("scans run blocks only in workflows and composite actions, only in block scalars", () => {
    const source = lines("steps:", "  - run: |", "      # in a script", '  - run: "echo # not"');
    assert.deepEqual(texts("deploy/steps.yml", source), []);
    assert.deepEqual(texts(".github/workflows/ci.yml", source), ["# in a script"]);
    assert.deepEqual(texts("action.yml", source), ["# in a script"]);
    assert.deepEqual(texts(".github/actions/setup/action.yaml", source), ["# in a script"]);
  });

  it("scans run blocks in workflows as shell", () => {
    const source = lines(
      "jobs:",
      "  a:",
      "    steps:",
      "      - run: | # one",
      "          echo \"#x\" '#y' $# \u0024{#v} \u0024{IMAGE#ghcr.io/} # two",
      "          cat <<EOF",
      "          # not",
      "          EOF",
      "        env:",
      "          NOTE: |",
      "            # not",
      "      - run: echo # three",
    );
    assert.deepEqual(
      extractComments(".github/workflows/ci.yml", source).map((found) => [found.line, found.text]),
      [
        [4, "# one"],
        [5, "# two"],
        [12, "# three"],
      ],
    );
  });

  it("skips strings in TOML", () => {
    const source = lines(
      'color = "#fff" # one',
      "url = 'http://x/#a'",
      'escaped = "a \\" # not"',
      'multi = """',
      "# not",
      '"""',
      "literal = '''",
      "# not",
      "'''",
      "# two",
    );
    assert.deepEqual(texts("fly.toml", source), ["# one", "# two"]);
  });

  it("skips quotes, expansions, heredocs and words containing a hash in shell", () => {
    const source = lines(
      "#!/bin/sh",
      "echo \"#fff\" '#000' $'a\\'#' a#b http://x/#a",
      'if [ "$#" -eq 0 ] || [ $# -gt 2 ]; then exit 1; fi',
      "len=\u0024{#name} repo=\u0024{IMAGE#ghcr.io/} n=$((1 << 2))",
      "cat <<EOF",
      "# not",
      "EOF",
      "cat <<-'END'",
      "\t# not",
      "\tEND",
      "x=$(echo a) # one",
      "echo;# two",
    );
    assert.deepEqual(texts("run.sh", source), ["# one", "# two"]);
  });

  it("does not open a heredoc at a here-string", () => {
    assert.deepEqual(texts("run.sh", lines("cat <<<foo", "# one", "grep x <<< 'lit'", "# two")), [
      "# one",
      "# two",
    ]);
    assert.deepEqual(texts("Dockerfile", lines("FROM x", "RUN cat <<<foo", "# one")), ["# one"]);
  });

  it("treats << inside arithmetic and quotes as text", () => {
    const source = lines(
      "(( x = 1<<2 ))",
      "# one",
      "y=$(( x << 1 )) # two",
      'echo "a<<b"',
      "# three",
    );
    assert.deepEqual(texts("run.sh", source), ["# one", "# two", "# three"]);
    assert.deepEqual(texts("Dockerfile", lines("FROM x", 'RUN echo "a<<b"', "# one")), ["# one"]);
  });

  it("counts directives, comment lines and shell comments in RUN, but not data heredocs", () => {
    const source = lines(
      "# syntax=docker/dockerfile:1.7",
      "FROM node:24",
      "RUN echo a#b \\",
      "  # one",
      "  && true # two",
      "RUN <<EOF",
      "set -e",
      "# three",
      "echo '#not'",
      "EOF",
      "RUN cat <<EOF > /etc/x",
      "# data",
      "EOF",
      "COPY <<-EOT /etc/x",
      "\t# data",
      "\tEOT",
      'ENV A="#fff" B=x#y',
      "LABEL note=a # data",
    );
    assert.deepEqual(texts("Dockerfile", source), [
      "# syntax=docker/dockerfile:1.7",
      "# one",
      "# two",
      "# three",
    ]);
  });

  it("skips quoted values and a hash inside a value in dotenv files", () => {
    const source = lines(
      "# one",
      'COLOR="#fff" # two',
      "ACCENT='#000'",
      "URL=http://x/#a",
      "TAG=a#b",
      'MULTI="line',
      '# still the value"',
      "PORT=8080 # three",
    );
    assert.deepEqual(texts(".env.example", source), ["# one", "# two", "# three"]);
  });

  it("counts only lines that start with a hash in ignore files", () => {
    assert.deepEqual(texts(".gitignore", lines("# one", "\\#literal", "a#b", "  # two")), [
      "# one",
      "# two",
    ]);
  });
});

describe("the frozen stock", () => {
  const base = snapshot({
    "src/a.ts": lines("// keeps the queue ordered", "export const a = 1;", ""),
    "src/b.ts": "export const b = 2;\n",
  });

  it("passes an unchanged tree", () => {
    const result = check(base, base);
    assert.equal(result.comments.length, 0);
    assert.equal(report(result).ok, true);
  });

  it("passes a comment moved to another file", () => {
    const result = check(
      base,
      snapshot({
        "src/a.ts": "export const a = 1;\n",
        "src/b.ts": lines("export const b = 2;", "  // keeps the queue ordered", ""),
      }),
    );
    assert.deepEqual(result.comments, []);
  });

  it("passes a renamed file", () => {
    const result = check(
      base,
      snapshot({
        "src/renamed.ts": lines("// keeps the queue ordered", "export const a = 1;", ""),
        "src/b.ts": "export const b = 2;\n",
      }),
    );
    assert.deepEqual(result.comments, []);
  });

  it("passes a re-indented block comment", () => {
    const before = snapshot({ "a.ts": lines("/**", " * Two", " * lines.", " */", "export {};") });
    const after = snapshot({
      "a.ts": lines("    /**", "     * Two", "     * lines.", "     */", "export {};"),
    });
    assert.deepEqual(check(before, after).comments, []);
  });

  it("fails a reworded comment", () => {
    const result = check(
      base,
      snapshot({
        "src/a.ts": lines("// keeps the queue in order", "export const a = 1;", ""),
        "src/b.ts": "export const b = 2;\n",
      }),
    );
    assert.deepEqual(
      result.comments.map((found) => found.text),
      ["// keeps the queue in order"],
    );
  });

  it("fails a copy of an existing comment and points at the copy", () => {
    const result = check(
      base,
      snapshot({
        "src/a.ts": lines("// keeps the queue ordered", "export const a = 1;", ""),
        "src/b.ts": lines("// keeps the queue ordered", "export const b = 2;", ""),
      }),
    );
    assert.deepEqual(
      result.comments.map((found) => found.file),
      ["src/b.ts"],
    );
  });

  it("passes a deleted comment", () => {
    const result = check(
      base,
      snapshot({ "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 2;\n" }),
    );
    assert.equal(report(result).ok, true);
  });
});

describe("prose files", () => {
  const base = snapshot({}, { "README.md": "blob-readme", "docs/guide.md": "blob-guide" });

  it("fails a new Markdown file", () => {
    const result = check(
      base,
      snapshot(
        {},
        { "README.md": "blob-readme", "docs/guide.md": "blob-guide", "docs/notes.md": "x" },
      ),
    );
    assert.deepEqual(result.files, ["docs/notes.md"]);
  });

  it("fails every prose extension, in any case", () => {
    const added = ["a.mdx", "b.txt", "c.rst", "d.adoc", "E.MD"];
    const result = check(
      snapshot(),
      snapshot({}, Object.fromEntries(added.map((path) => [path, path]))),
    );
    assert.deepEqual(result.files, ["E.MD", "a.mdx", "b.txt", "c.rst", "d.adoc"]);
  });

  it("passes edits to existing files", () => {
    const result = check(
      base,
      snapshot({}, { "README.md": "changed", "docs/guide.md": "changed" }),
    );
    assert.deepEqual(result.files, []);
  });

  it("passes a renamed file with the same content", () => {
    const result = check(
      base,
      snapshot({}, { "README.md": "blob-readme", "docs/moved.md": "blob-guide" }),
    );
    assert.deepEqual(result.files, []);
  });

  it("passes an authorized file", () => {
    const authorizations = { entries: [entry({ kind: "file", path: "docs/notes.md" })] };
    const result = check(
      base,
      snapshot(
        {},
        { "README.md": "blob-readme", "docs/guide.md": "blob-guide", "docs/notes.md": "x" },
        authorizations,
      ),
    );
    assert.equal(report(result).ok, true);
  });
});

describe("authorization entries", () => {
  const comment = "// the vendor rejects lowercase headers";
  const base = snapshot({ "src/a.ts": "export const a = 1;\n" });
  const head = (authorizations) =>
    snapshot({ "src/a.ts": lines(comment, "export const a = 1;", "") }, {}, authorizations);
  const commentEntry = (fields = {}) =>
    entry({ kind: "comment", file: "src/a.ts", sha256: commentHash(comment), ...fields });

  it("passes an authorized comment", () => {
    const result = check(base, head({ entries: [commentEntry()] }));
    assert.equal(report(result).ok, true);
  });

  it("authorizes one copy of the comment, not every copy", () => {
    const result = check(
      base,
      snapshot(
        { "src/a.ts": lines(comment, comment, "export const a = 1;", "") },
        {},
        { entries: [commentEntry()] },
      ),
    );
    assert.deepEqual(
      result.comments.map((found) => found.line),
      [2],
    );
  });

  it("fails when the authorized comment is reworded", () => {
    const result = check(
      base,
      head({ entries: [commentEntry({ sha256: commentHash("// the vendor rejects headers") })] }),
    );
    assert.equal(result.comments.length, 1);
    assert.match(result.errors.join("\n"), /matches nothing/);
  });

  it("fails an expired entry", () => {
    const result = check(base, head({ entries: [commentEntry({ expires: "2026-11-16" })] }));
    assert.match(result.errors.join("\n"), /expired on 2026-11-16/);
    assert.equal(report(result).ok, false);
  });

  it("passes an entry on its expiry day", () => {
    const result = check(base, head({ entries: [commentEntry({ expires: "2026-11-17" })] }));
    assert.equal(report(result).ok, true);
  });

  it("fails an entry that matches nothing", () => {
    const result = check(
      base,
      snapshot({ "src/a.ts": "export const a = 1;\n" }, {}, { entries: [commentEntry()] }),
    );
    assert.match(result.errors.join("\n"), /matches nothing/);
  });

  it("fails a file entry whose file was deleted", () => {
    const result = check(
      snapshot({}, { "docs/a.md": "x" }),
      snapshot({}, {}, { entries: [entry({ kind: "file", path: "docs/a.md" })] }),
    );
    assert.match(result.errors.join("\n"), /matches nothing/);
  });

  it("keeps a file entry for a file not added yet, and lists it", () => {
    const result = check(
      snapshot(),
      snapshot({}, {}, { entries: [entry({ kind: "file", path: "docs/later.md" })] }),
    );
    assert.equal(report(result).ok, true);
    assert.match(report(result).text, /Authorization waiting for its file: file docs\/later\.md/);
  });

  it("fails an unknown category", () => {
    const result = check(base, head({ entries: [commentEntry({ category: "convenience" })] }));
    assert.match(result.errors.join("\n"), /unknown category convenience/);
  });

  for (const field of ["file", "sha256", "category", "reason", "expires", "approval"]) {
    it(`fails a missing ${field}`, () => {
      const broken = commentEntry();
      delete broken[field];
      const result = check(base, head({ entries: [broken] }));
      assert.match(result.errors.join("\n"), new RegExp(`is missing ${field}`));
      assert.equal(report(result).ok, false);
    });
  }

  it("fails a missing approval.by and an unknown field", () => {
    const result = check(
      base,
      head({ entries: [commentEntry({ approval: { at: "2026-11-01" }, note: "x" })] }),
    );
    assert.match(result.errors.join("\n"), /is missing approval\.by/);
    assert.match(result.errors.join("\n"), /unknown field note/);
  });

  it("accepts an approval signature", () => {
    const result = check(
      base,
      head({ entries: [commentEntry({ approval: { ...approval, signature: "sig" } })] }),
    );
    assert.equal(report(result).ok, true);
  });

  it("fails a glob or a non-prose path in a file entry", () => {
    const result = check(
      snapshot(),
      snapshot(
        {},
        {},
        {
          entries: [
            entry({ kind: "file", path: "docs/*.md" }),
            entry({ kind: "file", path: "a.json" }),
          ],
        },
      ),
    );
    assert.match(result.errors.join("\n"), /uses a glob/);
    assert.match(result.errors.join("\n"), /not a prose file/);
  });

  it("fails a missing authorization file", () => {
    const result = check(snapshot(), snapshot({}, {}, null));
    assert.match(result.errors.join("\n"), /is missing/);
  });

  it("prints one line per added or changed entry", () => {
    const before = snapshot({}, {}, { entries: [entry({ kind: "file", path: "a.md" })] });
    const after = snapshot(
      {},
      { "a.md": "x", "b.md": "y" },
      {
        entries: [
          entry({ kind: "file", path: "a.md", expires: "2027-06-01" }),
          entry({ kind: "file", path: "b.md" }),
        ],
      },
    );
    const text = report(check(before, after)).text;
    assert.deepEqual(
      text
        .split("\n")
        .filter((line) => line.startsWith("AUTHORIZATION ENTRY"))
        .map((line) => line.split(" category")[0]),
      ["AUTHORIZATION ENTRY CHANGED: file a.md", "AUTHORIZATION ENTRY ADDED: file b.md"],
    );
  });

  it("prints nothing for unchanged entries", () => {
    const same = snapshot(
      {},
      { "a.md": "x" },
      { entries: [entry({ kind: "file", path: "a.md" })] },
    );
    assert.doesNotMatch(report(check(same, same)).text, /AUTHORIZATION ENTRY/);
  });
});

describe("the command", () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), "check-comments.mjs");
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe" });

  const repository = () => {
    const root = mkdtempSync(join(tmpdir(), "check-comments-"));
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.email", "test@example.com");
    git(root, "config", "user.name", "test");
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, ".github"));
    copyFileSync(script, join(root, "scripts", "check-comments.mjs"));
    symlinkSync(join(dirname(script), "..", "node_modules"), join(root, "node_modules"));
    writeFileSync(join(root, ".gitignore"), "node_modules\n");
    writeFileSync(join(root, ".github", "authorizations.json"), '{"entries": []}\n');
    writeFileSync(join(root, "src", "a.ts"), lines("// existing", "export const a = 1;", ""));
    writeFileSync(join(root, "README.md"), "readme\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "base");
    git(root, "checkout", "-qb", "change");
    return root;
  };

  const run = (root) =>
    spawnSync(process.execPath, [join(root, "scripts", "check-comments.mjs"), "--base", "main"], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_ACTIONS: "",
      },
    });

  it("follows symlinks to prose and source files", () => {
    const root = repository();
    mkdirSync(join(root, "data"));
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "data", "notes.json"), "notes\n");
    symlinkSync("../data/notes.json", join(root, "docs", "NOTES.md"));
    writeFileSync(join(root, "data", "impl.tpl"), "// hidden\nexport {};\n");
    symlinkSync("../data/impl.tpl", join(root, "src", "z.ts"));
    symlinkSync("data", join(root, "lib"));
    writeFileSync(join(root, "data", "hidden.data"), "// through a directory\nexport {};\n");
    symlinkSync("lib/hidden.data", join(root, "ev.ts"));
    symlinkSync("data/", join(root, "slash"));
    symlinkSync("slash/hidden.data", join(root, "ev2.ts"));
    git(root, "add", ".");
    git(root, "commit", "-qm", "links");
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /docs\/NOTES\.md: new prose file/);
    assert.match(result.stderr, /src\/z\.ts:1: new comment/);
    assert.match(result.stderr, /ev\.ts:1: new comment/);
    assert.match(result.stderr, /ev2\.ts:1: new comment/);
  });

  it("keeps symlinked source files that are already on the base", () => {
    const root = repository();
    writeFileSync(join(root, "data.tpl"), "// existing link\nexport {};\n");
    symlinkSync("../data.tpl", join(root, "src", "z.ts"));
    writeFileSync(join(root, "src", "c.ts"), "// chained\nexport {};\n");
    symlinkSync("c.ts", join(root, "src", "b.ts"));
    symlinkSync("b.ts", join(root, "src", "x.ts"));
    symlinkSync("/etc/hostname", join(root, "src", "outside.ts"));
    symlinkSync(join(root, "src", "c.ts"), join(root, "src", "absolute.ts"));
    symlinkSync("loop.ts", join(root, "src", "loop.ts"));
    symlinkSync("loopx", join(root, "loopx"));
    git(root, "add", ".");
    git(root, "commit", "-qm", "links");
    git(root, "checkout", "-qb", "later");
    const result = spawnSync(
      process.execPath,
      [join(root, "scripts", "check-comments.mjs"), "--base=change"],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
  });

  it("compares shell scripts without an extension and workflow run blocks with the base", () => {
    const root = repository();
    mkdirSync(join(root, "bin"));
    mkdirSync(join(root, ".github", "workflows"));
    const workflow = (extra) =>
      lines("jobs:", "  a:", "    steps:", "      - run: |", "          # existing", extra, "");
    writeFileSync(join(root, "bin", "start"), lines("#!/bin/sh", "# existing", "exec node", ""));
    writeFileSync(join(root, ".github", "workflows", "ci.yml"), workflow("          true"));
    git(root, "add", ".");
    git(root, "commit", "-qm", "scripts");
    git(root, "checkout", "-qb", "scripts");
    assert.equal(
      spawnSync(
        process.execPath,
        [join(root, "scripts", "check-comments.mjs"), "--base", "change"],
        { cwd: root, encoding: "utf8" },
      ).status,
      0,
    );
    writeFileSync(
      join(root, "bin", "start"),
      lines("#!/bin/sh", "# existing", "exec node # why", ""),
    );
    writeFileSync(join(root, ".github", "workflows", "ci.yml"), workflow("          true # why"));
    const result = spawnSync(
      process.execPath,
      [join(root, "scripts", "check-comments.mjs"), "--base", "change"],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /bin\/start:3: new comment/);
    assert.match(result.stderr, /\.github\/workflows\/ci\.yml:6: new comment/);
  });

  it("passes a change that moves code and renames a file", () => {
    const root = repository();
    git(root, "mv", "src/a.ts", "src/b.ts");
    writeFileSync(join(root, "src", "b.ts"), lines("export const a = 1;", "// existing", ""));
    const result = run(root);
    assert.equal(result.status, 0, result.stderr);
  });

  it("fails a new comment and an uncommitted Markdown file and names the way out", () => {
    const root = repository();
    writeFileSync(
      join(root, "src", "a.ts"),
      lines("// existing", "export const a = 1; // why", ""),
    );
    writeFileSync(join(root, "NOTES.md"), "notes\n");
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /src\/a\.ts:2: new comment/);
    assert.match(result.stderr, /\/\/ why/);
    assert.match(result.stderr, /NOTES\.md: new prose file/);
    assert.match(result.stderr, /1\. Remove it and fix the cause\./);
    assert.match(
      result.stderr,
      /2\. State the constraint in the code itself: a name, a type, a test or a lint rule\./,
    );
    assert.match(result.stderr, /3\. Explain the change in the pull request description instead\./);
    assert.match(result.stderr, /an author cannot grant an exception to themselves/);
  });
});
