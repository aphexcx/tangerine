import pino from "pino";
import { describe, expect, it } from "vitest";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";

const log = pino({ level: "silent" });

function appWith(config: Record<string, unknown> = {}) {
  return createApp({
    log,
    config: { NODE_ENV: "test", PUBLIC_BASE_URL: "http://localhost:3000", ...config },
  } as Deps);
}

const plain = appWith();
const configured = appWith({ SOURCE_URL: "https://example.test/source" });

async function homepage(app = plain): Promise<string> {
  return (await app.request("/")).text();
}

function dataUris(html: string, pattern: RegExp): string[] {
  return [...html.matchAll(pattern)].map((match) => match[1] ?? "");
}

function pngSize(base64: string): [number, number] {
  const header = Buffer.from(base64, "base64");
  expect(header.subarray(1, 4).toString()).toBe("PNG");
  return [header.readUInt32BE(16), header.readUInt32BE(20)];
}

describe("public instance page", () => {
  it("serves the homepage without authentication or external service dependencies", async () => {
    const response = await plain.request("/");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    expect(html).toContain('<html lang="en">');
    expect(html).toContain("<title>Tangerine</title>");
    expect(html).toContain('name="viewport"');
    expect(html).toContain('name="description"');
    expect(html).toContain("This instance runs Tangerine.");
    expect(html).not.toMatch(/<script\b|<form\b|<iframe\b/);
  });

  it("names the product and carries its mark", async () => {
    const html = await homepage();
    expect(html).toContain("<span>Tangerine</span>");
    expect(html).toContain('<img class="mark" src="data:image/svg+xml;base64,');
    expect(html).toContain('alt=""');
  });

  it("keeps a single h1 and labelled landmarks", async () => {
    const html = await homepage();
    expect([...html.matchAll(/<h1\b/g)]).toHaveLength(1);
    expect(html).toContain('<main class="wrap">');
    expect(html).toContain('<nav aria-label="Instance endpoints">');
    expect(html).toContain("<footer>");
  });

  it("points at the health endpoints and the API documentation", async () => {
    const html = await homepage();
    for (const href of ["/docs", "/openapi.json", "/healthz", "/readyz"]) {
      expect(html).toContain(`href="${href}"`);
    }
  });

  it("carries the AGPL notice and the section 13 obligation", async () => {
    const html = await homepage();
    expect(html).toContain("GNU Affero General Public License v3.0 only (AGPL-3.0-only)");
    expect(html).toContain("Section 13");
  });

  it("holds only the name and mark, one statement, the endpoint links and the licence footer", async () => {
    const html = await homepage();
    const body = html.slice(html.indexOf("<body>"), html.indexOf("</body>"));
    const tags = [...body.matchAll(/<([a-z][a-z0-9]*)\b/g)].map((match) => match[1]);
    expect(tags).toEqual([
      "body",
      "main",
      "header",
      "img",
      "span",
      "h1",
      "p",
      "nav",
      "ul",
      "li",
      "a",
      "li",
      "a",
      "li",
      "a",
      "li",
      "a",
      "footer",
      "p",
      "p",
      "p",
    ]);
  });

  it("carries no sales copy or pricing", async () => {
    const html = await homepage();
    for (const phrase of [
      "per minute",
      "managed hosting",
      "Start with managed",
      "View the source",
      "license works",
      "Compare the two options",
      "Free",
    ]) {
      expect(html).not.toContain(phrase);
    }
    expect(html).not.toMatch(/\$\s?\d/);
  });

  it("links only to its own endpoints or to embedded data when no source is configured", async () => {
    const html = await homepage();
    const references = [...html.matchAll(/\b(?:href|src)="([^"]*)"/g)].map(
      (match) => match[1] ?? "",
    );
    expect(references.length).toBeGreaterThan(5);
    for (const reference of references) {
      expect(reference).toMatch(/^(\/(docs|openapi\.json|healthz|readyz)|data:)/);
    }
    expect(html).toContain("No source link is configured for this instance.");
  });

  it("renders the configured source link and escapes it", async () => {
    const html = await homepage(configured);
    expect(html).toContain(
      '<a href="https://example.test/source">Corresponding source for this instance</a>',
    );
    expect(html).not.toContain("No source link is configured");
    const query = appWith({ SOURCE_URL: "https://example.test/source?a=1&b=2" });
    expect(await homepage(query)).toContain('href="https://example.test/source?a=1&amp;b=2"');
  });

  it("escapes every character that could break out of the href", async () => {
    const hostile = appWith({ SOURCE_URL: 'https://example.test/a"><script>alert(1)</script>' });
    const html = await homepage(hostile);
    expect(html).toContain("&quot;&gt;&lt;script&gt;");
    expect(html).not.toMatch(/<script\b/);
  });

  it("is self-contained, with no external assets", async () => {
    const html = await homepage();
    expect(dataUris(html, /\b(?:srcset|poster)="([^"]*)"/g)).toEqual([]);
    const cssUrls = dataUris(html, /url\(\s*["']?([^"')]+)/g);
    for (const url of cssUrls) expect(url).toMatch(/^data:/);
    expect(html).not.toContain("@import");
    expect(html).not.toMatch(/<link\b[^>]*\bhref="(?!data:)/);
  });

  it("ships the favicon set at its declared sizes", async () => {
    const html = await homepage();
    const svg = dataUris(html, /rel="icon" href="(data:image\/svg\+xml;base64,[^"]+)"/g);
    expect(svg).toHaveLength(1);
    const declared = [
      ...html.matchAll(
        /type="image\/png" sizes="(\d+)x\d+" href="data:image\/png;base64,([^"]+)"/g,
      ),
    ];
    expect(declared).toHaveLength(2);
    for (const match of declared) {
      const [width, height] = pngSize(match[2] ?? "");
      expect([width, height]).toEqual([Number(match[1]), Number(match[1])]);
    }
    const apple = dataUris(
      html,
      /rel="apple-touch-icon" sizes="180x180" href="data:image\/png;base64,([^"]+)"/g,
    );
    expect(apple).toHaveLength(1);
    expect(pngSize(apple[0] ?? "")).toEqual([180, 180]);
  });

  it("follows the reader's color scheme", async () => {
    const html = await homepage();
    expect(html).toContain('<meta name="color-scheme" content="light dark" />');
    expect(html).toContain('name="theme-color" content="#f8f6ef"');
    expect(html).toContain('name="theme-color" content="#141a15"');
    expect(html).toContain("prefers-color-scheme: dark");
    expect(html).toContain("--ink: #f1eee4;");
    expect(html).toContain("--accent: #ff9a6b;");
  });

  it("keeps the endpoint links at least 44px tall", async () => {
    const html = await homepage();
    expect(html).toMatch(/\.links a \{[^}]*min-height: 44px;/);
  });
});
