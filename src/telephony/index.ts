import type { Db } from "../db/client.js";
import type { Deps } from "../deps.js";
import { createRetellAdapter } from "../retell/adapter.js";
import { createRetellClient } from "../retell/client.js";
import { SqliteCallLeases } from "../retell/lease.js";
import type { GatewayTokenManager } from "../retell/token-manager.js";
import { createTwilioAdapter } from "./twilio.js";
import type { TelephonyAdapter } from "./types.js";

export function createTelephonyAdapters(
  deps: Deps,
  db: Db,
  gatewayTokens: GatewayTokenManager | null,
): TelephonyAdapter[] {
  const adapters: TelephonyAdapter[] = [];
  if (deps.config.TELEPHONY_PROVIDER !== "retell") adapters.push(createTwilioAdapter(deps));
  if (deps.config.TELEPHONY_PROVIDER !== "twilio") {
    adapters.push(
      createRetellAdapter(deps, {
        api: createRetellClient(
          deps.config,
          gatewayTokens ? () => gatewayTokens.getToken() : undefined,
          gatewayTokens ? { onUnauthorized: () => gatewayTokens.refreshNow() } : {},
        ),
        leases: new SqliteCallLeases(db),
      }),
    );
  }
  return adapters;
}
