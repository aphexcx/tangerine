import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { lineBridge, numberBridge, reportBridge } from "../../src/operations/bridge-services.js";
import { bridgeRequest } from "../../src/operations/control-plane-bridge.js";
import type { Actor } from "../../src/operations/types.js";

const config = loadConfig({
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "http://localhost:3000",
  TANGERINE_DB_PATH: ":memory:",
  ANTHROPIC_API_KEY: "test-key",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test-token",
});
const actor: Actor = {
  surface: "http",
  orgId: "org",
  keyId: "key",
  scopes: ["read"],
  propertyIds: null,
};
afterEach(() => vi.restoreAllMocks());

it.each([
  "https://control.example/api/cell/lines",
  "https://control.example/api/cell/lines/",
  "https://control.example/api/cell",
])("routes each bridge from %s", async (base) => {
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ ok: true }));
  const configured = {
    ...config,
    CONTROL_PLANE_BRIDGE_URL: base,
    CONTROL_PLANE_BRIDGE_CREDENTIAL: `11111111-1111-4111-8111-111111111111.${Buffer.alloc(32, 1).toString("base64url")}`,
  };
  for (const bridge of [lineBridge, reportBridge, numberBridge]) {
    await bridgeRequest(configured, actor, {
      bridge,
      method: "GET",
      suffix: "?limit=1",
      requestId: "request",
    });
    const lastCall = fetch.mock.lastCall;
    if (!lastCall) throw new Error("Missing bridge request");
    const [url, init] = lastCall;
    expect(String(url)).toBe(`https://control.example/api/cell${bridge.path}?limit=1`);
    const assertion = new Headers(init?.headers).get("x-cell-assertion")?.split(".");
    if (!assertion?.[2]) throw new Error("Missing assertion");
    const claims = JSON.parse(Buffer.from(assertion[2], "base64url").toString());
    expect(claims).toMatchObject({ aud: bridge.audience, path: `/api/cell${bridge.path}?limit=1` });
  }
});
