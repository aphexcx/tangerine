import assert from "node:assert/strict";
import { SECRETS } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

const first = Buffer.alloc(32, 251).toString("base64");
const second = Buffer.alloc(32, 250).toString("base64url");
const keyring = `current:${first}, previous:${second}`;
const reason =
  "docker run failed (1): error: Invalid configuration: PMS_CREDENTIAL_KEYS: PMS_CREDENTIAL_KEYS must be comma-separated id:base64 pairs of 32-byte keys";

export const pmsKeyConfig: Scenario = {
  name: "pms-key-config",
  summary: "Boot with a synthetic sealing keyring; doctor and reseal reject malformed keys.",
  proves: ["lifecycle.config.pms_keys"],
  line: { kind: "legacy" },
  env: { PMS_CREDENTIAL_KEYS: keyring },
  async run({ cell, observe }) {
    const deployment = {
      TELEPHONY_PROVIDER: "retell",
      TANGERINE_LLM_PROVIDER: "anthropic",
      PUBLIC_BASE_URL: "https://verify.invalid",
      ANTHROPIC_API_KEY: SECRETS.modelKey,
      RETELL_API_KEY: SECRETS.retellKey,
      RETELL_WEBSOCKET_SECRET: SECRETS.socketSecret,
    };
    const run = (args: string[], value: string) =>
      cell.cli(args, undefined, {
        ...(args[0] === "doctor" ? deployment : {}),
        PMS_CREDENTIAL_KEYS: value,
      });
    const preflight = await run(["doctor"], keyring);
    assert.equal(JSON.parse(preflight).database, "ok");
    assert.ok(!preflight.includes(first) && !preflight.includes(second));
    assert.deepEqual(JSON.parse(await run(["pms", "reseal"], keyring)), { resealed: 0 });
    for (const args of [["doctor"], ["pms", "reseal"]]) {
      for (const input of [`current:${first}!`, `${keyring},`, ",,,"]) {
        await assert.rejects(
          () => run(args, input),
          (error: unknown) => error instanceof Error && error.message === reason,
        );
      }
    }
    observe("pms-key-config", { preflight: "ok", resealed: 0, rejected: 6 });
  },
};
