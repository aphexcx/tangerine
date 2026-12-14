import { appfolioConnector } from "./connectors/appfolio/connector.js";
import { buildiumConnector } from "./connectors/buildium/connector.js";
import { rentvineConnector } from "./connectors/rentvine/connector.js";
import type { ConnectorRegistry } from "./sync.js";
import type { PmsConnector } from "./types.js";

export function createConnectorRegistry(): ConnectorRegistry {
  const connectors: PmsConnector[] = [rentvineConnector, appfolioConnector, buildiumConnector];
  return new Map(connectors.map((connector) => [connector.kind, connector]));
}
