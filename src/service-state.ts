import type { Config } from "./config.js";

export const SUSPENDED_ERROR = {
  code: "service_suspended",
  message: "This Tangerine is suspended. Update billing to resume.",
} as const;

export const SUSPENDED_VOICE_MESSAGE =
  "This maintenance line is temporarily unavailable. Please contact your property manager directly.";

export const SUSPENDED_TEXT_MESSAGE =
  "The maintenance line is temporarily unavailable. Please try again later or contact your office.";

export function isSuspended(config: Pick<Config, "SERVICE_STATE">): boolean {
  return config.SERVICE_STATE === "suspended";
}
