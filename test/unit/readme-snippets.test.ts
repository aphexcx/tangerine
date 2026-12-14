import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { WEBHOOK_EVENT_TYPES } from "../../src/db/schema.js";
import { CreateResident, CreateUnit, IdParam, WebhookEnvelope } from "../../src/http/schemas.js";
import { signPayload } from "../../src/webhooks/sign.js";

const docs = {
  "Quick start: Retell AI": "INSTALL.md",
  "Environment variables": "CONFIGURATION.md",
  Webhooks: "API.md",
  Operations: "OPERATIONS.md",
} as const;

describe("Documentation provider setup", () => {
  it("distinguishes the provider inspection ID from the application's local call UUID", () => {
    const setup = section("Quick start: Retell AI");
    expect(setup).toContain("--call-id <providerCallId>");
    expect(setup).toContain("Use its `callId` **local UUID**");
    expect(IdParam.safeParse({ id: "call_synthetic" }).success).toBe(false);
    expect(IdParam.safeParse({ id: "00000000-0000-4000-8000-000000000001" }).success).toBe(true);
  });

  it("loads the Retell environment example without direct carrier credentials", () => {
    const [snippet] = fences(section("Quick start: Retell AI"), "dotenv");
    if (!snippet) throw new Error("Missing Retell environment example");
    const env = parseEnv(
      snippet.replace("REPLACE_PROPERTY_UUID", "00000000-0000-4000-8000-000000000001"),
    );
    const config = loadConfig({ ...env, DATABASE_URL: "postgres://test:test@localhost/test" });
    expect(config.TELEPHONY_PROVIDER).toBe("retell");
    expect(config.TWILIO_ACCOUNT_SID).toBe("");
    expect(config.TWILIO_AUTH_TOKEN).toBe("");
    expect(config.RETELL_BINDINGS).toEqual([
      {
        agentId: "agent_REPLACE",
        phoneNumber: "+15550002000",
        propertyId: "00000000-0000-4000-8000-000000000001",
      },
    ]);
    expect(config.VOICE_MODEL).toBe("claude-sonnet-5-5");
    expect(config.TRIAGE_MODEL).toBe("claude-opus-5-5");
  });

  it("documents every example environment key and matches runtime defaults", () => {
    const env = parseEnv(readFileSync(new URL("../../.env.example", import.meta.url), "utf8"));
    const table = section("Environment variables");
    for (const name of Object.keys(env)) expect(table).toContain(`| \`${name}\``);
    const defaults = loadConfig({
      PUBLIC_BASE_URL: "https://example.test",
      DATABASE_URL: "unused",
      ANTHROPIC_API_KEY: "test",
      TWILIO_ACCOUNT_SID: "test",
      TWILIO_AUTH_TOKEN: "test",
    });
    for (const row of table.matchAll(/\|\s*`([A-Z_]+)`\s*\|\s*`([^`]+)`\s*\|/g)) {
      const key = row[1] as keyof typeof defaults;
      const value = defaults[key];
      expect(Array.isArray(value) ? JSON.stringify(value) : String(value), key).toBe(row[2]);
      expect(env[key], key).toBe(row[2]);
    }
  });

  it("validates the synthetic Retell unit and resident seed payloads against API schemas", () => {
    const setup = section("Quick start: Retell AI");
    const payloads = [...setup.matchAll(/-d '([^']+)'/g)].map(
      (match) =>
        JSON.parse(
          (match[1] ?? "").replace("<unitId>", "00000000-0000-4000-8000-000000000002"),
        ) as unknown,
    );
    expect(payloads).toHaveLength(2);
    expect(CreateUnit.parse(payloads[0])).toEqual({ label: "4B" });
    expect(CreateResident.parse(payloads[1])).toEqual({
      name: "Test Resident",
      unitId: "00000000-0000-4000-8000-000000000002",
    });
    expect(setup).toContain("/v1/properties/<propertyId>/units");
    expect(setup).toContain("/v1/residents");
  });
});

function section(title: keyof typeof docs): string {
  const document = readFileSync(new URL(`../../docs/${docs[title]}`, import.meta.url), "utf8");
  const start = document.indexOf(`\n## ${title}\n`);
  if (start < 0) throw new Error(`Documentation has no section "${title}"`);
  const body = document.slice(start + 1);
  const end = body.indexOf("\n## ", 1);
  return end < 0 ? body : body.slice(0, end);
}

function fences(text: string, lang: string): string[] {
  return [...text.matchAll(new RegExp(`\`\`\`${lang}\\n([\\s\\S]*?)\`\`\``, "g"))].map(
    (m) => m[1] ?? "",
  );
}

describe("Documentation webhooks section", () => {
  const webhooks = section("Webhooks");

  it("shows one envelope per event type, each matching the WebhookEnvelope schema", () => {
    const examples = fences(webhooks, "json").map((json) => JSON.parse(json) as unknown);
    expect(examples.length).toBeGreaterThan(0);
    const types: string[] = [];
    for (const example of examples) {
      const parsed = WebhookEnvelope.safeParse(example);
      expect(parsed.error?.issues ?? [], JSON.stringify(example)).toEqual([]);
      if (parsed.success) types.push(parsed.data.type);
    }
    expect([...new Set(types)].sort()).toEqual([...WEBHOOK_EVENT_TYPES].sort());
  });

  it("documents the retry schedule and attempt budget that the worker uses", () => {
    expect(webhooks).toContain("30s, 1m, 5m, 15m, 1h, 3h, 6h (8 attempts in all");
    expect(webhooks).not.toContain("12h");
  });

  it("ships a verifier snippet that returns false, never throws, on a malformed signature", () => {
    const [snippet] = fences(webhooks, "js");
    if (!snippet) throw new Error("Documentation has no js snippet in the Webhooks section");
    const body = snippet.replace(/^import .*$/m, "").replace(/^export /m, "");
    const factory = new Function(
      "createHmac",
      "timingSafeEqual",
      `${body}\nreturn verifyTangerine;`,
    );
    const verify = factory(createHmac, timingSafeEqual) as (
      secret: string,
      rawBody: string,
      header: string,
    ) => boolean;

    const secret = "whsec_readme";
    const raw = JSON.stringify({ id: "d1", type: "call.triaged" });
    const now = Math.floor(Date.now() / 1000);
    expect(verify(secret, raw, signPayload(secret, raw, now))).toBe(true);
    expect(verify(secret, `${raw} `, signPayload(secret, raw, now))).toBe(false);
    expect(verify("other", raw, signPayload(secret, raw, now))).toBe(false);
    expect(verify(secret, raw, `t=${now},v1=${"g".repeat(64)}`)).toBe(false);
    expect(verify(secret, raw, `t=${now},v1=${"0".repeat(63)}g`)).toBe(false);
    expect(verify(secret, raw, `t=${now},v1=00`)).toBe(false);
    expect(verify(secret, raw, "")).toBe(false);
  });
});

describe("Documentation operations section", () => {
  it("names the OpenAPI document and docs paths", () => {
    const operations = section("Operations");
    expect(operations).toContain("`GET /openapi.json`");
    expect(operations).toContain("`GET /docs`");
  });
});
