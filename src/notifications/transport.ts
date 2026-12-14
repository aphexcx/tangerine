import { isIP } from "node:net";
import nodemailer from "nodemailer";
import type { Config } from "../config.js";
import type { notificationDeliveries } from "../db/schema.js";
import { ApiError } from "../http/errors.js";
import { notificationBridge, notificationRecipientBridge } from "../operations/bridge-services.js";
import { bridgeConfigured, bridgeRequest } from "../operations/control-plane-bridge.js";

export type SendResult = {
  state: "sent" | "retry" | "failed" | "unknown" | "not_configured" | "waiting_confirmation";
  error?: string;
};
type NotificationDelivery = typeof notificationDeliveries.$inferSelect;

export async function hostedRecipientStatuses(
  config: Config,
  orgId: string,
  recipients: string[],
): Promise<Array<"pending" | "confirmed">> {
  const result = await bridgeRequest(
    config,
    {
      surface: "cli-local",
      orgId,
      keyId: "notifications-worker",
      scopes: ["write"],
      propertyIds: null,
    },
    {
      method: "POST",
      suffix: "",
      requestId: crypto.randomUUID(),
      bridge: notificationRecipientBridge,
      body: { action: "status_batch", recipients },
    },
  );
  if (
    !result ||
    typeof result !== "object" ||
    !("states" in result) ||
    !Array.isArray(result.states) ||
    result.states.length !== recipients.length ||
    result.states.some((state: unknown) => state !== "pending" && state !== "confirmed")
  )
    throw new Error("Notification service unavailable");
  return result.states;
}

export async function hostedRecipient(
  config: Config,
  orgId: string,
  recipient: string,
  propertyName?: string,
): Promise<"pending" | "confirmed"> {
  const result = await bridgeRequest(
    config,
    {
      surface: "cli-local",
      orgId,
      keyId: "notifications-worker",
      scopes: ["write"],
      propertyIds: null,
    },
    {
      method: "POST",
      suffix: "",
      requestId: crypto.randomUUID(),
      bridge: notificationRecipientBridge,
      body:
        propertyName === undefined
          ? { action: "status", recipient }
          : { action: "request", recipient, propertyName },
    },
  );
  if (
    result &&
    typeof result === "object" &&
    "state" in result &&
    (result.state === "pending" || result.state === "confirmed")
  )
    return result.state;
  throw new Error("Notification service unavailable");
}

export function smtpTransportOptions(config: Config) {
  const host = config.SMTP_HOST.toLowerCase();
  const loopback =
    host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
  return {
    host: host === "localhost" ? "127.0.0.1" : config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_SECURE,
    requireTLS: !config.SMTP_SECURE && !loopback,
    ...(config.SMTP_USER ? { auth: { user: config.SMTP_USER, pass: config.SMTP_PASSWORD } } : {}),
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  };
}

export function transportConfigured(config: Config, transport?: "smtp" | "bridge" | null): boolean {
  if (transport === "smtp") return Boolean(config.SMTP_HOST && config.SMTP_FROM);
  if (transport === "bridge") return bridgeConfigured(config);
  return Boolean((config.SMTP_HOST && config.SMTP_FROM) || bridgeConfigured(config));
}

export async function sendNotification(
  config: Config,
  delivery: NotificationDelivery,
  propertyName: string,
): Promise<SendResult> {
  if (delivery.transport !== "bridge" && config.SMTP_HOST && config.SMTP_FROM) {
    const transport = nodemailer.createTransport(smtpTransportOptions(config));
    try {
      const result = await transport.sendMail({
        from: config.SMTP_FROM,
        to: delivery.recipient,
        subject: delivery.subject,
        text: delivery.text,
        html: delivery.html,
      });
      return result.accepted.length
        ? { state: "sent" }
        : { state: "failed", error: "SMTP server rejected the recipient" };
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "responseCode" in error
          ? Number(error.responseCode)
          : 0;
      if (code >= 500) return { state: "failed", error: `SMTP rejected the message (${code})` };
      if (code >= 400)
        return { state: "retry", error: `SMTP temporarily rejected the message (${code})` };
      const originalCode =
        typeof error === "object" && error !== null && "originalCode" in error
          ? String(error.originalCode)
          : "";
      const errorCode =
        typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
      if (["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(originalCode) || errorCode === "EDNS")
        return { state: "retry", error: "SMTP connection failed before sending" };
      return { state: "unknown", error: "SMTP outcome is unknown" };
    } finally {
      transport.close();
    }
  }
  if (delivery.transport === "smtp" || !bridgeConfigured(config))
    return { state: "not_configured", error: "Email transport is not configured" };
  try {
    const outcome = await bridgeRequest(
      config,
      {
        surface: "cli-local",
        orgId: delivery.orgId,
        keyId: "notifications-worker",
        scopes: ["write"],
        propertyIds: null,
      },
      {
        method: "POST",
        suffix: "",
        bridge: notificationBridge,
        idempotencyKey: delivery.id,
        requestId: delivery.id,
        body: {
          deliveryId: delivery.id,
          propertyId: delivery.propertyId,
          propertyName,
          recipient: delivery.recipient,
          subject: delivery.subject,
          text: delivery.text,
          html: delivery.html,
        },
      },
    );
    if (outcome && typeof outcome === "object" && "status" in outcome) {
      if (outcome.status === "sent") return { state: "sent" };
      if (outcome.status === "failed")
        return { state: "failed", error: "Hosted notification was rejected" };
      if (outcome.status === "unknown")
        return { state: "unknown", error: "Hosted delivery outcome is unknown" };
      if (outcome.status === "waiting_confirmation") return { state: "waiting_confirmation" };
    }
    return { state: "retry", error: "Hosted notification service unavailable" };
  } catch (error) {
    if (error instanceof ApiError && error.status === 409)
      return { state: "unknown", error: "Hosted delivery outcome is unknown" };
    if (error instanceof ApiError && error.status === 422)
      return { state: "failed", error: "Hosted notification was rejected" };
    return { state: "retry", error: "Hosted notification service unavailable" };
  }
}
