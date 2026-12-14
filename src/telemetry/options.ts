import { type Config, refreshesGatewayTokens } from "../config.js";
import type { TelemetryOptions } from "./index.js";

export function telemetryOptions(
  config: Pick<Config, "RETELL_AUTH_MODE" | "RETELL_GATEWAY_TOKEN_REFRESH_URL">,
  telemetryToken: () => string | null,
): TelemetryOptions {
  if (!refreshesGatewayTokens(config)) return {};
  return {
    headersProvider: async () => {
      const token = telemetryToken();
      return token ? { Authorization: `Bearer ${token}` } : {};
    },
  };
}
