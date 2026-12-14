import { isIP } from "node:net";
import { z } from "zod";
import { parseCredentialKeys } from "./integrations/pms/credentials.js";
import {
  E164,
  isProtectedRetellNumber,
  parseProtectedRetellNumbers,
} from "./retell/protected-numbers.js";

const bool = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");

const optionalHttpsUrl = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.url({ protocol: /^https$/, message: "must be an absolute HTTPS URL" }).optional(),
);

const namedLines = z
  .string()
  .trim()
  .default("")
  .transform((value, ctx): ReadonlySet<string> | null => {
    const lines = new Set(
      value
        .split(",")
        .map((line) => line.trim())
        .filter(Boolean),
    );
    if (lines.has("all")) {
      ctx.addIssue({ code: "custom", message: "must name line ids; all is not accepted" });
      return z.NEVER;
    }
    return lines.size ? lines : null;
  });
const unitInterval = z
  .string()
  .trim()
  .default("")
  .transform((value, ctx): number | null => {
    if (value === "") return null;
    const parsed = /^\d*\.?\d+$/.test(value) ? Number(value) : Number.NaN;
    if (!(parsed >= 0 && parsed <= 1)) {
      ctx.addIssue({ code: "custom", message: "must be a number from 0 to 1" });
      return z.NEVER;
    }
    return parsed;
  });
const BINDINGS_MESSAGE = "must be a JSON array of unique number/agent/property bindings";

export const retellBindingsSchema = z
  .string()
  .default("[]")
  .transform((value, ctx) => {
    const binding = z
      .object({
        agentId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        phoneNumber: z.string().regex(E164),
        propertyId: z.uuid(),
        emergencyTransferNumber: z.string().regex(E164).optional(),
        line: z.unknown().optional(),
      })
      .strict();
    try {
      const result = z.array(binding).max(100).parse(JSON.parse(value));
      if (new Set(result.map((b) => b.phoneNumber)).size !== result.length) throw new Error();
      if (
        result.some(
          (b) =>
            b.emergencyTransferNumber &&
            result.some((destination) => destination.phoneNumber === b.emergencyTransferNumber),
        )
      )
        throw new Error();
      return result;
    } catch {
      ctx.addIssue({ code: "custom", message: BINDINGS_MESSAGE });
      return z.NEVER;
    }
  });

const fields = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  MANAGED_PRIVATE_HOST: z.string().default(""),
  MANAGED_PRIVATE_PORT: z.coerce.number().int().min(0).max(65535).default(0),
  MANAGED_WRITE_ASSERTION_SECRET: z.string().default(""),
  CONTROL_PLANE_BRIDGE_URL: z.string().default(""),
  CONTROL_PLANE_BRIDGE_CREDENTIAL: z.string().default(""),
  SMTP_HOST: z.string().default(""),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: bool.default(false),
  SMTP_USER: z.string().default(""),
  SMTP_PASSWORD: z.string().default(""),
  SMTP_FROM: z.string().default(""),
  CONSOLE_BASE_URL: z.string().url().or(z.literal("")).default(""),
  API_RATE_LIMIT_REQUESTS: z.coerce.number().int().min(1).default(120),
  API_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86400).default(60),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  LOG_PRETTY: bool.default(false),
  GIT_COMMIT: z.string().trim().default(""),
  BUILT_AT: z.string().trim().default(""),
  INTERNAL_API_TOKEN: z.string().trim().default(""),
  SERVICE_STATE: z.enum(["active", "suspended"]).default("active"),
  PUBLIC_BASE_URL: z
    .string()
    .url()
    .transform((u) => u.replace(/\/+$/, "")),
  TANGERINE_DB_PATH: z.string().min(1).default("/data/tangerine.db"),
  LITESTREAM_CONFIG: z.string().trim().default(""),
  LITESTREAM_S3_BUCKET: z.string().trim().default(""),
  TANGERINE_CHECKPOINT_INTERVAL_SECONDS: z.coerce.number().int().min(0).default(300),
  TANGERINE_LLM_PROVIDER: z.enum(["anthropic", "openai", "openrouter"]).default("anthropic"),
  ANTHROPIC_API_KEY: z.string().default(""),
  OPENAI_API_KEY: z.string().default(""),
  OPENROUTER_API_KEY: z.string().default(""),
  VOICE_MODEL: z.string().default("claude-sonnet-5-5"),
  TRIAGE_MODEL: z.string().default("claude-opus-5-5"),
  TELEPHONY_PROVIDER: z.enum(["twilio", "retell", "both"]).default("twilio"),
  TWILIO_ACCOUNT_SID: z.string().default(""),
  TWILIO_AUTH_TOKEN: z.string().default(""),
  TWILIO_VALIDATE_SIGNATURES: bool.default(true),
  RECORD_CALLS: bool.default(false),
  RETELL_API_KEY: z.string().default(""),
  RETELL_BASE_URL: z
    .string()
    .url()
    .default("https://api.retellai.com")
    .transform((u) => u.replace(/\/+$/, "")),
  RETELL_AUTH_MODE: z.enum(["account", "gateway"]).default("account"),
  RETELL_GATEWAY_TOKEN: z.string().default(""),
  RETELL_GATEWAY_TOKEN_REFRESH_URL: z
    .string()
    .url()
    .or(z.literal(""))
    .default("")
    .transform((u) => u.replace(/\/+$/, "")),
  RETELL_GATEWAY_TOKEN_FILE: z.string().trim().default(""),
  WEBHOOK_TRUST_MODE: z.enum(["retell", "gateway"]).default("retell"),
  RETELL_GATEWAY_WEBHOOK_SECRET: z.string().default(""),
  SMS_GATEWAY_WEBHOOK_SECRET: z.string().default(""),
  RETELL_WEBSOCKET_SECRET: z.string().default(""),
  RETELL_WEBSOCKET_PREVIOUS_SECRET: z.string().default(""),
  RETELL_OPENING_ROUTER: bool.default(true),
  RETELL_RECONCILE_POLL_MS: z.coerce.number().int().positive().default(60_000),
  RETELL_RECONCILE_AFTER_MS: z.coerce.number().int().positive().default(60_000),
  RETELL_ANSWER_HEDGE: bool.default(false),
  RETELL_ANSWER_HEDGE_LINES: namedLines,
  RETELL_INTERRUPTION_SENSITIVITY: unitInterval,
  RETELL_PROTECTED_NUMBERS: z
    .string()
    .default("")
    .transform((value, ctx) => {
      try {
        return parseProtectedRetellNumbers(value);
      } catch {
        ctx.addIssue({ code: "custom", message: "must be comma-separated E.164 numbers" });
        return z.NEVER;
      }
    }),
  RETELL_BINDINGS: retellBindingsSchema,
  /**
   * Where this deployment publishes its corresponding source, the offer AGPL-3.0 section 13 asks
   * an operator running a modified version to make. Optional; the instance page says no link is
   * configured rather than inventing one.
   */
  SOURCE_URL: optionalHttpsUrl,
  PMS_CREDENTIAL_KEYS: z
    .string()
    .default("")
    .transform((value, ctx) => {
      try {
        return parseCredentialKeys(value);
      } catch (err) {
        ctx.addIssue({ code: "custom", message: (err as Error).message });
        return z.NEVER;
      }
    }),
  WEB_CHAT_ENABLED: bool.default(false),
  WIDGET_DEMO: bool.default(false),
  SMS_ENABLED: bool.default(false),
  SMS_PROVIDER: z.enum(["telnyx"]).default("telnyx"),
  TELNYX_API_KEY: z.string().default(""),
  TELNYX_PUBLIC_KEY: z.string().default(""),
  TELNYX_MESSAGING_PROFILE_ID: z.string().default(""),
  TELNYX_API_BASE_URL: z.string().url().default("https://api.telnyx.com"),
  SMS_DRY_RUN: bool.default(false),
  TRUSTED_PROXY_CIDRS: z.string().default(""),
  WORKER_POLL_MS: z.coerce.number().int().positive().default(2000),
});

const schema = fields
  .refine(
    (config) =>
      !config.RETELL_BINDINGS.some((b) =>
        [b.phoneNumber, b.emergencyTransferNumber].some(
          (number) =>
            number !== undefined &&
            isProtectedRetellNumber(number, config.RETELL_PROTECTED_NUMBERS),
        ),
      ),
    {
      path: ["RETELL_BINDINGS"],
      message: BINDINGS_MESSAGE,
      when: (payload) =>
        !payload.issues.some(
          (issue) =>
            !issue.path?.length ||
            ["RETELL_BINDINGS", "RETELL_PROTECTED_NUMBERS"].includes(String(issue.path[0])),
        ),
    },
  )
  .refine(
    (config) => {
      if (!config.MANAGED_PRIVATE_HOST && !config.MANAGED_PRIVATE_PORT) return true;
      const host = config.MANAGED_PRIVATE_HOST;
      const first = Number.parseInt(host.split(":")[0] ?? "", 16);
      return (
        isIP(host) === 6 &&
        first >= 0xfc00 &&
        first <= 0xfdff &&
        config.MANAGED_PRIVATE_PORT > 0 &&
        config.MANAGED_PRIVATE_PORT !== config.PORT
      );
    },
    {
      path: ["MANAGED_PRIVATE_HOST"],
      message: "private listener requires a unique-local IPv6 address and a distinct port",
    },
  );

export type Config = z.infer<typeof schema>;

const runtimeSchema = schema
  .refine(
    (config) => config.TANGERINE_LLM_PROVIDER !== "anthropic" || !!config.ANTHROPIC_API_KEY.trim(),
    {
      message: "required when TANGERINE_LLM_PROVIDER=anthropic",
      path: ["ANTHROPIC_API_KEY"],
      when: (payload) =>
        !payload.issues.some((issue) =>
          ["TANGERINE_LLM_PROVIDER", "ANTHROPIC_API_KEY"].includes(String(issue.path?.[0])),
        ),
    },
  )
  .refine(
    (config) => config.TANGERINE_LLM_PROVIDER !== "openai" || !!config.OPENAI_API_KEY.trim(),
    {
      message: "required when TANGERINE_LLM_PROVIDER=openai",
      path: ["OPENAI_API_KEY"],
      when: (payload) =>
        !payload.issues.some((issue) =>
          ["TANGERINE_LLM_PROVIDER", "OPENAI_API_KEY"].includes(String(issue.path?.[0])),
        ),
    },
  )
  .refine(
    (config) =>
      config.TANGERINE_LLM_PROVIDER !== "openrouter" || !!config.OPENROUTER_API_KEY.trim(),
    {
      message: "required when TANGERINE_LLM_PROVIDER=openrouter",
      path: ["OPENROUTER_API_KEY"],
      when: (payload) =>
        !payload.issues.some((issue) =>
          ["TANGERINE_LLM_PROVIDER", "OPENROUTER_API_KEY"].includes(String(issue.path?.[0])),
        ),
    },
  );

export function refreshesGatewayTokens(
  config: Pick<Config, "RETELL_AUTH_MODE" | "RETELL_GATEWAY_TOKEN_REFRESH_URL">,
): boolean {
  return config.RETELL_AUTH_MODE === "gateway" && config.RETELL_GATEWAY_TOKEN_REFRESH_URL !== "";
}

export function asksOpeningRouter(
  config: Pick<Config, "RETELL_OPENING_ROUTER" | "TANGERINE_LLM_PROVIDER" | "VOICE_MODEL">,
): boolean {
  return (
    config.RETELL_OPENING_ROUTER &&
    (config.TANGERINE_LLM_PROVIDER === "anthropic" ||
      (config.TANGERINE_LLM_PROVIDER === "openrouter" &&
        config.VOICE_MODEL.startsWith("anthropic/")))
  );
}

const databaseSchema = fields.pick({ TANGERINE_DB_PATH: true });
const credentialKeysSchema = fields.pick({ PMS_CREDENTIAL_KEYS: true });

export class ConfigError extends Error {}

function parse<T>(parser: z.ZodType<T>, env: NodeJS.ProcessEnv): T {
  const parsed = parser.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new ConfigError(`Invalid configuration: ${issues}`);
  }
  return parsed.data;
}

export function loadCliConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return loadConfig(
    {
      PUBLIC_BASE_URL: "http://localhost:3000",
      ...env,
    },
    { allowIncomplete: true },
  );
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { allowIncomplete?: boolean } = {},
): Config {
  if (env == null || typeof env !== "object")
    throw new ConfigError("Invalid configuration: expected an environment object");
  const config = parse(options.allowIncomplete ? schema : runtimeSchema, {
    ...env,
    ...(env.MANAGED_PRIVATE_PORT && env.MANAGED_PRIVATE_PORT !== "0" && !env.MANAGED_PRIVATE_HOST
      ? { MANAGED_PRIVATE_HOST: env.FLY_PRIVATE_IP }
      : {}),
    ...(env.TANGERINE_LLM_PROVIDER === "openai"
      ? {
          VOICE_MODEL: env.VOICE_MODEL ?? "gpt-5-mini",
          TRIAGE_MODEL: env.TRIAGE_MODEL ?? "gpt-5",
        }
      : env.TANGERINE_LLM_PROVIDER === "openrouter"
        ? {
            VOICE_MODEL: env.VOICE_MODEL ?? "anthropic/claude-sonnet-5.5",
            TRIAGE_MODEL: env.TRIAGE_MODEL ?? "anthropic/claude-opus-5.5",
          }
        : {}),
  });
  if (options.allowIncomplete) return config;
  const missing: string[] = [];
  if (config.RETELL_AUTH_MODE === "gateway" && !config.RETELL_GATEWAY_TOKEN)
    missing.push("RETELL_GATEWAY_TOKEN (required when RETELL_AUTH_MODE=gateway)");
  if (config.WEBHOOK_TRUST_MODE === "gateway" && !config.RETELL_GATEWAY_WEBHOOK_SECRET)
    missing.push("RETELL_GATEWAY_WEBHOOK_SECRET (required when WEBHOOK_TRUST_MODE=gateway)");
  if (
    config.WEBHOOK_TRUST_MODE === "gateway" &&
    config.SMS_ENABLED &&
    config.SMS_PROVIDER === "telnyx" &&
    !config.SMS_GATEWAY_WEBHOOK_SECRET
  )
    missing.push(
      "SMS_GATEWAY_WEBHOOK_SECRET (required when WEBHOOK_TRUST_MODE=gateway and SMS is enabled)",
    );
  if (config.TELEPHONY_PROVIDER !== "retell") {
    if (!config.TWILIO_ACCOUNT_SID) missing.push("TWILIO_ACCOUNT_SID");
    if (!config.TWILIO_AUTH_TOKEN) missing.push("TWILIO_AUTH_TOKEN");
  }
  if (config.TELEPHONY_PROVIDER !== "twilio") {
    // The account key authenticates REST calls and verifies Retell's own webhook signature; a
    // gateway may supply both, and only then may the cell run without it.
    if (
      (config.RETELL_AUTH_MODE !== "gateway" || config.WEBHOOK_TRUST_MODE !== "gateway") &&
      !config.RETELL_API_KEY
    )
      missing.push("RETELL_API_KEY");
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(config.RETELL_WEBSOCKET_SECRET))
      missing.push("RETELL_WEBSOCKET_SECRET (32-128 URL-safe characters)");
    if (
      config.RETELL_WEBSOCKET_PREVIOUS_SECRET &&
      !/^[A-Za-z0-9_-]{32,128}$/.test(config.RETELL_WEBSOCKET_PREVIOUS_SECRET)
    )
      missing.push("RETELL_WEBSOCKET_PREVIOUS_SECRET (empty, or 32-128 URL-safe characters)");
    if (
      config.RETELL_WEBSOCKET_PREVIOUS_SECRET &&
      config.RETELL_WEBSOCKET_PREVIOUS_SECRET === config.RETELL_WEBSOCKET_SECRET
    )
      missing.push("RETELL_WEBSOCKET_PREVIOUS_SECRET (must differ from RETELL_WEBSOCKET_SECRET)");
    if (new URL(config.PUBLIC_BASE_URL).protocol !== "https:" && config.NODE_ENV !== "test")
      missing.push("PUBLIC_BASE_URL (HTTPS required for Retell)");
  }
  if (missing.length) throw new ConfigError(`Invalid configuration: ${missing.join("; ")}`);
  return config;
}

export function loadDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
  return parse(databaseSchema, env).TANGERINE_DB_PATH;
}

export function loadPmsCredentialKeys(
  env: NodeJS.ProcessEnv = process.env,
): Config["PMS_CREDENTIAL_KEYS"] {
  return parse(credentialKeysSchema, env).PMS_CREDENTIAL_KEYS;
}
