import { describe, expect, it } from "vitest";
import { chunkText } from "../../src/documents/chunk.js";

describe("chunkText", () => {
  it("returns no chunks for empty input", () => {
    expect(chunkText("")).toEqual([]);
    expect(chunkText("   \n\n  ")).toEqual([]);
  });

  it("packs short paragraphs into one chunk", () => {
    const out = chunkText("Para one.\n\nPara two.\n\nPara three.", 200);
    expect(out).toEqual(["Para one.\n\nPara two.\n\nPara three."]);
  });

  it("starts a new chunk when the next paragraph would exceed maxChars", () => {
    const a = "a".repeat(60);
    const b = "b".repeat(60);
    const out = chunkText(`${a}\n\n${b}`, 100);
    expect(out).toEqual([a, b]);
  });

  it("splits an oversized paragraph on sentence boundaries", () => {
    const sentence = "The water heater is in the hall closet. ";
    const paragraph = sentence.repeat(10).trim();
    const out = chunkText(paragraph, 100);
    expect(out.length).toBeGreaterThan(1);
    for (const c of out) expect(c.length).toBeLessThanOrEqual(100);
    expect(out.join(" ").replace(/\s+/g, " ")).toBe(paragraph.replace(/\s+/g, " "));
  });

  it("hard-splits a sentence longer than maxChars", () => {
    const long = "x".repeat(250);
    const out = chunkText(long, 100);
    expect(out).toEqual(["x".repeat(100), "x".repeat(100), "x".repeat(50)]);
  });

  it("normalizes CRLF and is deterministic", () => {
    const text = "One.\r\n\r\nTwo.";
    expect(chunkText(text)).toEqual(chunkText(text));
    expect(chunkText(text)).toEqual(["One.\n\nTwo."]);
  });
});

describe("chunkText headings", () => {
  const body =
    "The landlord maintains the water heater. Tenant pays if damage is caused by neglect.";

  it("carries a heading into the chunk that holds its paragraph", () => {
    const filler = "Lorem ipsum dolor sit amet, consectetur adipiscing elit sed do. "
      .repeat(17)
      .trim();
    expect(filler.length).toBeGreaterThan(1050);
    const out = chunkText(`${filler}\n\nWater heater responsibility\n\n${body}`, 1200);
    expect(out).toEqual([filler, `Water heater responsibility\n\n${body}`]);
  });

  it("treats a markdown heading the same way", () => {
    const filler = "Sentence number one of the preamble text. ".repeat(4).trim();
    const out = chunkText(`${filler}\n\n## Water heater\n\n${body}`, 200);
    expect(out).toEqual([filler, `## Water heater\n\n${body}`]);
  });

  it("keeps a heading with the first piece of an oversized paragraph, within maxChars", () => {
    const sentence = "The water heater is in the hall closet. ";
    const paragraph = sentence.repeat(10).trim();
    const out = chunkText(`Water heater\n\n${paragraph}`, 120);
    expect(out[0]?.startsWith("Water heater\n\nThe water heater")).toBe(true);
    for (const c of out) expect(c.length).toBeLessThanOrEqual(120);
    expect(out.join(" ").replace(/\s+/g, " ")).toBe(
      `Water heater ${paragraph}`.replace(/\s+/g, " "),
    );
  });

  it("packs a heading and its paragraph together when both fit", () => {
    expect(chunkText(`Gutters\n\n${body}\n\nPests\n\nTenant handles ants.`, 1200)).toEqual([
      `Gutters\n\n${body}\n\nPests\n\nTenant handles ants.`,
    ]);
  });

  it("emits a trailing heading and does not treat sentences as headings", () => {
    expect(chunkText("Body one.\n\nOrphan heading", 1200)).toEqual(["Body one.\n\nOrphan heading"]);
    const a = "a".repeat(60);
    const b = "b".repeat(60);
    expect(chunkText(`${a}\n\n${b}`, 100)).toEqual([a, b]);
  });
});
