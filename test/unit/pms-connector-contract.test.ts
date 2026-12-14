import { describe, expect, it } from "vitest";
import { createConnectorRegistry } from "../../src/integrations/pms/registry.js";

const KEY = "synthetic-identifier-k7Q2";
const SECRET = "synthetic-secret-value-9Zp4";

describe("every shipped PMS connector", () => {
  it.each([...createConnectorRegistry().values()].map((connector) => [connector.kind, connector]))(
    "%s hints a credential with at most its last four identifier characters",
    (_kind, connector) => {
      const hint = connector.credentialHint({
        accessKey: KEY,
        clientId: KEY,
        secret: SECRET,
        clientSecret: SECRET,
        experimental: true,
      });
      expect({ hint, isSuffix: KEY.endsWith(hint) }).toEqual({
        hint: KEY.slice(-4),
        isSuffix: true,
      });
    },
  );
});
