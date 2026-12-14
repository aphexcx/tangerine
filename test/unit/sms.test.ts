import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { TelnyxProvider } from "../../src/sms/telnyx.js";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawPublicKey = publicKey
  .export({ format: "der", type: "spki" })
  .subarray(12)
  .toString("base64");
const now = 1_800_000_000_000;

function signed(body: string, timestamp = String(now / 1000)) {
  return {
    headers: {
      "telnyx-signature-ed25519": sign(
        null,
        Buffer.from(`${timestamp}|${body}`),
        privateKey,
      ).toString("base64"),
      "telnyx-timestamp": timestamp,
    },
    body: Buffer.from(body),
  };
}

function provider(fetchImpl?: typeof fetch) {
  return new TelnyxProvider({
    apiKey: "key",
    publicKey: rawPublicKey,
    messagingProfileId: "profile",
    apiBaseUrl: "https://telnyx.test",
    now: () => now,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

describe("Telnyx webhook verification", () => {
  it("accepts a fresh Ed25519 signature and rejects tampering or a stale timestamp", () => {
    const body = JSON.stringify({ data: { event_type: "message.received" } });
    const signedBody = signed(body);
    expect(provider().verifyWebhook(signedBody.headers, signedBody.body)).toBe(true);
    expect(provider().verifyWebhook(signedBody.headers, Buffer.from(`${body} `))).toBe(false);
    const stale = signed(body, String(now / 1000 - 301));
    expect(provider().verifyWebhook(stale.headers, stale.body)).toBe(false);
    expect(provider().verifyWebhook({}, signedBody.body)).toBe(false);
  });
});

describe("Telnyx payload parsing", () => {
  it("parses an inbound message and a delivery receipt", () => {
    const inbound = provider().parseInbound(
      Buffer.from(
        JSON.stringify({
          data: {
            event_type: "message.received",
            id: "event_1",
            occurred_at: "2026-11-05T03:00:00.000Z",
            payload: {
              id: "msg_1",
              from: { phone_number: "+15551234567" },
              to: [{ phone_number: "+15550001000" }],
              text: "My sink leaks.",
              media: [{ url: "https://media.example/1.jpg" }],
            },
          },
        }),
      ),
    );
    expect(inbound).toMatchObject({
      providerMessageId: "msg_1",
      from: "+15551234567",
      to: "+15550001000",
      text: "My sink leaks.",
      media: ["https://media.example/1.jpg"],
    });

    const receipt = provider().parseDeliveryReceipt(
      Buffer.from(
        JSON.stringify({
          data: {
            event_type: "message.finalized",
            payload: { id: "msg_1", to: [{ status: "delivered" }] },
          },
        }),
      ),
    );
    expect(receipt).toEqual({
      providerMessageId: "msg_1",
      status: "delivered",
      errorCode: null,
    });
  });

  it("returns null for an unrelated event or malformed JSON", () => {
    expect(provider().parseInbound(Buffer.from("not json"))).toBeNull();
    expect(
      provider().parseInbound(
        Buffer.from(JSON.stringify({ data: { event_type: "call.initiated" } })),
      ),
    ).toBeNull();
  });
});

describe("Telnyx send", () => {
  it("posts the message and returns the provider id", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ data: { id: "msg_2", to: [{ status: "queued" }] } }),
    ) as unknown as typeof fetch;
    const result = await provider(fetchImpl).sendMessage({
      from: "+15550001000",
      to: "+15551234567",
      text: "Thanks.",
      idempotencyKey: "local-1",
    });
    expect(result).toEqual({ providerMessageId: "msg_2", status: "queued" });
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://telnyx.test/v2/messages");
    expect(JSON.parse(String(init.body))).toMatchObject({
      from: "+15550001000",
      to: "+15551234567",
      text: "Thanks.",
      messaging_profile_id: "profile",
    });
  });

  it("returns a failed result for a provider error", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ errors: [{ code: "40300" }] }, { status: 403 }),
    ) as unknown as typeof fetch;
    const result = await provider(fetchImpl).sendMessage({
      from: "+15550001000",
      to: "+15551234567",
      text: "Thanks.",
    });
    expect(result).toEqual({ providerMessageId: null, status: "failed", errorCode: "40300" });
  });
});
