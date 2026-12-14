export type InboundSms = {
  providerMessageId: string;
  from: string;
  to: string;
  text: string;
  media: string[];
  receivedAt: Date;
};

export type DeliveryReceipt = {
  providerMessageId: string;
  status: "queued" | "sent" | "delivered" | "failed";
  errorCode: string | null;
};

export type SendResult =
  | { providerMessageId: string; status: "queued" | "sent" }
  | { providerMessageId: null; status: "failed"; errorCode: string };

export type SendInput = {
  from: string;
  to: string;
  text: string;
  messagingProfileId?: string;
  idempotencyKey?: string;
};

export interface SmsProvider {
  readonly name: "telnyx";
  verifyWebhook(headers: Record<string, string | undefined>, rawBody: Buffer): boolean;
  parseInbound(rawBody: Buffer): InboundSms | null;
  parseDeliveryReceipt(rawBody: Buffer): DeliveryReceipt | null;
  sendMessage(input: SendInput): Promise<SendResult>;
}
