import type { Context, MiddlewareHandler } from "hono";
import twilio from "twilio";
import { ApiError } from "../http/errors.js";
import type { Logger } from "../logger.js";

export type TwilioWebhookEnv = { Variables: { twilioParams: Record<string, string> } };

/**
 * The URL Twilio signed. `@hono/node-server` builds `c.req.url` from the socket, so behind TLS
 * termination it is `http://`; the public base URL is authoritative for scheme and host. The
 * query string is taken verbatim from the request: Twilio signs it as sent, never re-encoded.
 */
export function buildTwilioUrl(publicBaseUrl: string, c: Context): string {
  const raw = c.req.url;
  const q = raw.indexOf("?");
  const search = q === -1 ? "" : raw.slice(q);
  return `${publicBaseUrl}${c.req.path}${search}`;
}

export function twilioWebhookAuth(opts: {
  authToken: string;
  publicBaseUrl: string;
  validate: boolean;
  log: Logger;
}): MiddlewareHandler<TwilioWebhookEnv> {
  return async (c, next) => {
    const body = await c.req.text();
    const params = Object.fromEntries(new URLSearchParams(body));
    if (opts.validate) {
      const url = buildTwilioUrl(opts.publicBaseUrl, c);
      const header = c.req.header("x-twilio-signature") ?? "";
      const valid =
        header.length > 0 && twilio.validateRequest(opts.authToken, header, url, params);
      if (!valid) {
        opts.log.warn(
          { url, hasSignature: header.length > 0, paramKeys: Object.keys(params) },
          "twilio signature rejected",
        );
        throw new ApiError(403, "invalid_signature", "invalid Twilio signature");
      }
    }
    c.set("twilioParams", params);
    await next();
  };
}
