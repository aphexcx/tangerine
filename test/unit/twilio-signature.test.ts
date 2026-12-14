import { Hono } from "hono";
import pino from "pino";
import twilio from "twilio";
import { describe, expect, it } from "vitest";
import { errorHandler } from "../../src/http/errors.js";
import { type TwilioWebhookEnv, twilioWebhookAuth } from "../../src/twilio/signature.js";

const AUTH_TOKEN = "test_auth_token";
const PUBLIC_BASE_URL = "https://tangerine.example.test";
const log = pino({ level: "silent" });

function buildApp(validate: boolean) {
  const app = new Hono<TwilioWebhookEnv>();
  app.onError(errorHandler(log));
  app.use(
    twilioWebhookAuth({ authToken: AUTH_TOKEN, publicBaseUrl: PUBLIC_BASE_URL, validate, log }),
  );
  app.post("/twilio/voice", (c) => c.json(c.get("twilioParams")));
  return app;
}

function post(
  app: Hono<TwilioWebhookEnv>,
  path: string,
  params: Record<string, string>,
  signature?: string,
) {
  return app.request(`http://localhost:3000${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(signature === undefined ? {} : { "x-twilio-signature": signature }),
    },
    body: new URLSearchParams(params).toString(),
  });
}

describe("twilioWebhookAuth", () => {
  const params = { CallSid: "CA123", From: "+15551234567", To: "+15550001000" };

  it("rejects a request without a signature", async () => {
    const res = await post(buildApp(true), "/twilio/voice", params);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_signature" } });
  });

  it("rejects a signature computed over a different body", async () => {
    const sig = twilio.getExpectedTwilioSignature(AUTH_TOKEN, `${PUBLIC_BASE_URL}/twilio/voice`, {
      ...params,
      To: "+15559999999",
    });
    const res = await post(buildApp(true), "/twilio/voice", params, sig);
    expect(res.status).toBe(403);
  });

  it("rejects a signature computed with another auth token", async () => {
    const sig = twilio.getExpectedTwilioSignature(
      "other",
      `${PUBLIC_BASE_URL}/twilio/voice`,
      params,
    );
    const res = await post(buildApp(true), "/twilio/voice", params, sig);
    expect(res.status).toBe(403);
  });

  it("validates against the public base URL, not the socket scheme or host", async () => {
    const sig = twilio.getExpectedTwilioSignature(
      AUTH_TOKEN,
      `${PUBLIC_BASE_URL}/twilio/voice`,
      params,
    );
    const res = await post(buildApp(true), "/twilio/voice", params, sig);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(params);
  });

  it("keeps the query string in the signed URL", async () => {
    const sig = twilio.getExpectedTwilioSignature(
      AUTH_TOKEN,
      `${PUBLIC_BASE_URL}/twilio/voice?tenant=a%20b&x=1`,
      params,
    );
    const res = await post(buildApp(true), "/twilio/voice?tenant=a%20b&x=1", params, sig);
    expect(res.status).toBe(200);
  });

  it("still parses params when validation is disabled", async () => {
    const res = await post(buildApp(false), "/twilio/voice", params);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(params);
  });
});
