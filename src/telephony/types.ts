import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "../http/app.js";

export interface TelephonyAdapter {
  readonly provider: "twilio" | "retell";
  readonly capabilities: {
    readonly transfer: "twiml-dial" | "retell-cold-transfer";
    readonly recording: "application-controlled" | "provider-managed";
  };
  mount(app: OpenAPIHono<Env>): void;
  run(signal: AbortSignal): Promise<void>;
  drain(): Promise<void>;
  liveSessions(): number;
}
