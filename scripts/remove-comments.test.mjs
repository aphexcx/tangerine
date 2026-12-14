import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PRAGMA, removeComments } from "./remove-comments.mjs";

const lines = (...parts) => parts.join("\n");
const all = () => true;
const strip = (source, path = "a.ts", shouldRemove = all) =>
  removeComments(path, source, shouldRemove);

describe("removeComments", () => {
  it("deletes a comment that is alone on its line, with the line", () => {
    assert.equal(
      strip(lines("const a = 1;", "  // note", "const b = 2;", "")),
      lines("const a = 1;", "const b = 2;", ""),
    );
  });

  it("deletes a trailing comment and the spaces before it", () => {
    assert.equal(strip("const a = 1; // note\n"), "const a = 1;\n");
  });

  it("deletes an inline block comment and keeps one space", () => {
    assert.equal(strip("f(a, /* why */ b);\n"), "f(a, b);\n");
    assert.equal(strip("f(/* nothing */);\n"), "f();\n");
    assert.equal(strip("  /* lead */ go();\n"), "  go();\n");
    assert.equal(strip("return/*x*/value;\n"), "return value;\n");
    assert.equal(strip("let é/*c*/x;\n"), "let é x;\n");
    assert.equal(strip("y = a/*c*/.5;\n"), "y = a .5;\n");
    assert.equal(strip("y = 1./*c*/5;\n"), "y = 1. 5;\n");
    assert.equal(strip("let /*c*/x = a/* c */ b;\n"), "let x = a b;\n");
    assert.equal(strip("a +/*c*/+b;\n"), "a + +b;\n");
  });

  it("leaves no blank line when a multi-line comment opens a line before code", () => {
    assert.equal(
      strip(lines("if (a) {", "  /* one", "  two */ go();", "}", "")),
      lines("if (a) {", "  go();", "}", ""),
    );
  });

  it("recognizes the pragmas a tool reads", () => {
    for (const pragma of [
      '/// <reference types="node" />',
      "//# sourceMappingURL=a.js.map",
      "/* @__NO_SIDE_EFFECTS__ */",
      "/* v8 ignore next */",
      "/* @vite-ignore */",
      "// biome-ignore lint/x: y",
    ]) {
      assert.ok(PRAGMA.test(pragma), pragma);
    }
  });

  it("keeps the line break of a multi-line comment inside a statement", () => {
    assert.equal(
      strip(lines("function f() {", "  return /* a", "  b */ x;", "}", "")),
      lines("function f() {", "  return", "  x;", "}", ""),
    );
  });

  it("deletes a multi-line block comment with its lines", () => {
    assert.equal(
      strip(lines("a();", "/*", " * two", " */", "b();", "")),
      lines("a();", "b();", ""),
    );
  });

  it("collapses the blank lines a deleted comment leaves behind", () => {
    assert.equal(
      strip(lines("a();", "", "// note", "", "b();", "")),
      lines("a();", "", "b();", ""),
    );
    assert.equal(
      strip(lines("if (x) {", "  // note", "", "  go();", "}", "")),
      lines("if (x) {", "  go();", "}", ""),
    );
    assert.equal(
      strip(lines("if (x) {", "  go();", "", "  // note", "}", "")),
      lines("if (x) {", "  go();", "}", ""),
    );
    assert.equal(strip(lines("// header", "", "export {};", "")), lines("export {};", ""));
  });

  it("deletes an empty JSX expression that only held a comment", () => {
    assert.equal(
      strip(
        lines("const a = (", "  <div>", "    {/* note */}", "    <b />", "  </div>", ");", ""),
        "a.tsx",
      ),
      lines("const a = (", "  <div>", "    <b />", "  </div>", ");", ""),
    );
  });

  it("removes only the comments the predicate selects", () => {
    const source = lines("/** doc */", "// line", "export const a = 1;", "");
    assert.equal(
      strip(source, "a.ts", (comment) => comment.text.startsWith("//")),
      lines("/** doc */", "export const a = 1;", ""),
    );
  });

  it("never touches text that only looks like a comment", () => {
    const source = lines('const url = "https://x.test//a";', "const re = /\\/\\/ b/;", "");
    assert.equal(strip(source), source);
  });
});
