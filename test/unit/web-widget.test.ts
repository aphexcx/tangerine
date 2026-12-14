import { describe, expect, it } from "vitest";
import { WIDGET_SCRIPT } from "../../src/channels/web/widget.js";

describe("web chat widget script", () => {
  it("renders inside a closed shadow root", () => {
    expect(WIDGET_SCRIPT).toContain('attachShadow({ mode: "closed" })');
    expect(WIDGET_SCRIPT).not.toContain('mode: "open"');
  });

  it("never parses message or branding text as HTML", () => {
    const sinks =
      WIDGET_SCRIPT.match(
        /\.(?:innerHTML|outerHTML)\s*\+?=\s*[^;]+|insertAdjacentHTML|document\.write|DOMParser|createContextualFragment/g,
      ) ?? [];
    expect(sinks.filter((sink) => sink !== ".innerHTML = MARK")).toEqual([]);
  });

  it("keeps the session token in memory unless the page or key opts into session storage", () => {
    expect(WIDGET_SCRIPT).toContain(
      'var memoryOnly = script.getAttribute("data-storage") !== "session";',
    );
    expect(WIDGET_SCRIPT).toContain(
      'if (data.branding && data.branding.storage === "session") memoryOnly = false;',
    );
    const writes = WIDGET_SCRIPT.match(/[^\n]*sessionStorage\.setItem[^\n]*/g) ?? [];
    expect(writes.length).toBeGreaterThan(0);
    for (const line of writes) expect(line).toContain("if (!memoryOnly)");
    expect(WIDGET_SCRIPT).not.toContain("localStorage");
    expect(WIDGET_SCRIPT).not.toContain("document.cookie");
  });

  it("falls back from the WebSocket to the fetch-based event stream", () => {
    expect(WIDGET_SCRIPT).toContain("catch (e) { connectSse(); return; }");
    expect(WIDGET_SCRIPT).toContain("if (wsAttempts >= 2) { connectSse(); return; }");
    expect(WIDGET_SCRIPT).toContain('"/events"');
  });
});
