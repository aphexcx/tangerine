import type { Deps } from "../deps.js";
import { createSmsAdapter } from "../sms/adapter.js";
import { createWebChatAdapter } from "./web/adapter.js";

export type TextChannelAdapter = {
  readonly channel: "sms" | "web_chat";
  readonly provider: "telnyx" | "twilio" | "web";
  mount(app: import("@hono/zod-openapi").OpenAPIHono<import("../http/app.js").Env>): void;
  run(signal: AbortSignal): Promise<void>;
  drain(): Promise<void>;
};

export function createTextChannelAdapters(deps: Deps): TextChannelAdapter[] {
  const adapters: TextChannelAdapter[] = [];
  if (deps.config.WEB_CHAT_ENABLED) {
    const web = createWebChatAdapter(deps);
    adapters.push({
      channel: "web_chat",
      provider: "web",
      mount: web.mount,
      run: async () => undefined,
      drain: async () => undefined,
    });
  }
  if (
    deps.config.SMS_ENABLED &&
    deps.config.SMS_PROVIDER === "telnyx" &&
    deps.config.TELNYX_API_KEY &&
    (deps.config.WEBHOOK_TRUST_MODE === "gateway" || deps.config.TELNYX_PUBLIC_KEY)
  ) {
    const sms = createSmsAdapter(deps);
    adapters.push({
      channel: "sms",
      provider: "telnyx",
      mount: sms.mount,
      run: sms.run,
      drain: sms.drain,
    });
  }
  return adapters;
}
