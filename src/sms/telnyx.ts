import { createPublicKey, verify } from "node:crypto";
import type { DeliveryReceipt, InboundSms, SendInput, SendResult, SmsProvider } from "./types.js";

const SIGNATURE_HEADER = "telnyx-signature-ed25519";
const TIMESTAMP_HEADER = "telnyx-timestamp";
const MAX_SKEW_SECONDS = 300;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringAt(value: unknown, key: string): string | null {
  if (!isRecord(value)) return null;
  const field = value[key];
  return typeof field === "string" && field.length > 0 ? field : null;
}

function firstRecipient(payload: Json): Json | null {
  const to = payload.to;
  return Array.isArray(to) && isRecord(to[0]) ? to[0] : null;
}

function mediaUrls(payload: Json): string[] {
  const media = payload.media;
  if (!Array.isArray(media)) return [];
  return media
    .map((item) => (isRecord(item) ? stringAt(item, "url") : null))
    .filter((url): url is string => url !== null);
}

function receiptStatus(value: string | null): DeliveryReceipt["status"] {
  if (value === "delivered") return "delivered";
  if (value === "sent") return "sent";
  if (value === "failed" || value === "delivery_failed") return "failed";
  return "queued";
}

export type TelnyxOptions = {
  apiKey: string;
  publicKey: string;
  messagingProfileId?: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

/** Telnyx Messaging v2: Ed25519 webhooks and the JSON messages API. */
export class TelnyxProvider implements SmsProvider {
  readonly name = "telnyx" as const;
  private readonly apiKey: string;
  private readonly publicKey: string;
  private readonly messagingProfileId: string | undefined;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(options: TelnyxOptions) {
    this.apiKey = options.apiKey;
    this.publicKey = options.publicKey;
    this.messagingProfileId = options.messagingProfileId;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.telnyx.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  verifyWebhook(headers: Record<string, string | undefined>, rawBody: Buffer): boolean {
    const signature = headers[SIGNATURE_HEADER];
    const timestamp = headers[TIMESTAMP_HEADER];
    if (!signature || !timestamp) return false;
    const seconds = Number(timestamp);
    if (!Number.isFinite(seconds)) return false;
    if (Math.abs(this.now() / 1000 - seconds) > MAX_SKEW_SECONDS) return false;
    try {
      const key = createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(this.publicKey, "base64")]),
        format: "der",
        type: "spki",
      });
      return verify(
        null,
        Buffer.from(`${timestamp}|${rawBody.toString("utf8")}`),
        key,
        Buffer.from(signature, "base64"),
      );
    } catch {
      return false;
    }
  }

  parseInbound(rawBody: Buffer): InboundSms | null {
    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return null;
    }
    if (!isRecord(body) || !isRecord(body.data)) return null;
    const data = body.data;
    if (data.event_type !== "message.received" || !isRecord(data.payload)) return null;
    const payload = data.payload;
    const from = isRecord(payload.from) ? stringAt(payload.from, "phone_number") : null;
    const recipient = firstRecipient(payload);
    const to = recipient ? stringAt(recipient, "phone_number") : null;
    const providerMessageId = stringAt(payload, "id") ?? stringAt(data, "id");
    if (!from || !to || !providerMessageId) return null;
    const receivedAt = stringAt(payload, "received_at") ?? stringAt(data, "occurred_at");
    return {
      providerMessageId,
      from,
      to,
      text: typeof payload.text === "string" ? payload.text : "",
      media: mediaUrls(payload),
      receivedAt: receivedAt ? new Date(receivedAt) : new Date(this.now()),
    };
  }

  parseDeliveryReceipt(rawBody: Buffer): DeliveryReceipt | null {
    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return null;
    }
    if (!isRecord(body) || !isRecord(body.data)) return null;
    const data = body.data;
    if (data.event_type !== "message.sent" && data.event_type !== "message.finalized") return null;
    if (!isRecord(data.payload)) return null;
    const payload = data.payload;
    const providerMessageId = stringAt(payload, "id") ?? stringAt(data, "id");
    if (!providerMessageId) return null;
    const recipient = firstRecipient(payload);
    const status = receiptStatus(
      (recipient ? stringAt(recipient, "status") : null) ?? stringAt(payload, "status"),
    );
    const errors = payload.errors;
    const firstError = Array.isArray(errors) && isRecord(errors[0]) ? errors[0] : null;
    return {
      providerMessageId,
      status,
      errorCode: firstError ? stringAt(firstError, "code") : null,
    };
  }

  async sendMessage(input: SendInput): Promise<SendResult> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      "content-type": "application/json",
    };
    if (input.idempotencyKey) headers["idempotency-key"] = input.idempotencyKey;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.apiBaseUrl}/v2/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          from: input.from,
          to: input.to,
          text: input.text,
          ...((input.messagingProfileId ?? this.messagingProfileId)
            ? { messaging_profile_id: input.messagingProfileId ?? this.messagingProfileId }
            : {}),
          use_profile_webhooks: true,
        }),
      });
    } catch (err) {
      return {
        providerMessageId: null,
        status: "failed",
        errorCode: err instanceof Error ? err.message : "network_error",
      };
    }
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (!response.ok) {
      const errors = isRecord(body) && Array.isArray(body.errors) ? body.errors : [];
      const first = isRecord(errors[0]) ? errors[0] : null;
      return {
        providerMessageId: null,
        status: "failed",
        errorCode: first
          ? (stringAt(first, "code") ?? String(response.status))
          : String(response.status),
      };
    }
    const data = isRecord(body) && isRecord(body.data) ? body.data : null;
    const providerMessageId = data ? stringAt(data, "id") : null;
    if (!providerMessageId) {
      return { providerMessageId: null, status: "failed", errorCode: "missing_message_id" };
    }
    const recipient = data ? firstRecipient(data) : null;
    const status = receiptStatus(recipient ? stringAt(recipient, "status") : null);
    if (status === "failed") {
      return { providerMessageId: null, status: "failed", errorCode: "send_failed" };
    }
    return { providerMessageId, status: status === "delivered" ? "sent" : status };
  }
}
