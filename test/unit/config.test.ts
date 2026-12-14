import { describe, expect, it } from "vitest";
import {
  asksOpeningRouter,
  loadCliConfig,
  loadConfig,
  loadDatabasePath,
  loadPmsCredentialKeys,
} from "../../src/config.js";

const base = {
  PUBLIC_BASE_URL: "https://x.example/",
  DATABASE_URL: "postgres://u:p@h/db",
  ANTHROPIC_API_KEY: "k",
  TWILIO_ACCOUNT_SID: "AC1",
  TWILIO_AUTH_TOKEN: "t",
};

describe("loadConfig", () => {
  describe("PMS sealing key configuration", () => {
    const material = Buffer.alloc(32, 251);
    const standard = material.toString("base64");
    const url = material.toString("base64url");
    const loaders = [
      (env: NodeJS.ProcessEnv) => loadConfig({ ...base, ...env }).PMS_CREDENTIAL_KEYS,
      loadPmsCredentialKeys,
    ];

    it("accepts absent and wholly blank optional configuration", () => {
      for (const load of loaders) {
        for (const env of [{}, { PMS_CREDENTIAL_KEYS: "" }, { PMS_CREDENTIAL_KEYS: " \t\n " }]) {
          const keyring = load(env);
          expect(keyring.active).toBeNull();
          expect(keyring.keys.size).toBe(0);
        }
      }
    });

    it("preserves canonical standard and URL-safe keys, with or without padding", () => {
      for (const load of loaders) {
        const keyring = load({
          PMS_CREDENTIAL_KEYS: ` first:${standard}, second:${standard.slice(0, -1)}, third:${url}, fourth:${url}= `,
        });
        expect(keyring.active?.id).toBe("first");
        expect([...keyring.keys.keys()]).toEqual(["first", "second", "third", "fourth"]);
        expect([...keyring.keys.values()].every((key) => key.equals(material))).toBe(true);
      }
    });

    it.each([
      ["commas alone", ",,,"],
      ["trailing entry", `k1:${standard},`],
      ["leading entry", `,k1:${standard}`],
      ["blank middle entry", `k1:${standard},  ,k2:${url}`],
      ["trailing garbage", `k1:${standard}!`],
      ["embedded whitespace", `k1:${standard.slice(0, 5)} ${standard.slice(5)}`],
      ["mixed alphabets", `k1:${standard.replace("+", "-")}`],
      ["extra padding", `k1:${standard}=`],
      ["nonzero unused bits", `k1:${standard.slice(0, -2)}x=`],
      ["short key", `k1:${Buffer.alloc(31).toString("base64")}`],
      ["duplicate ID", `k1:${standard},k1:${url}`],
      ["empty key", "k1:"],
    ])("rejects %s without reporting key material", (_label, value) => {
      for (const load of loaders) {
        expect(() => load({ PMS_CREDENTIAL_KEYS: value })).toThrow(
          /^Invalid configuration: PMS_CREDENTIAL_KEYS: PMS_CREDENTIAL_KEYS must be comma-separated id:base64 pairs of 32-byte keys$/,
        );
      }
    });
  });

  it("reconciles open Retell calls every 60 s once they have been idle for 60 s by default", () => {
    const config = loadConfig(base);
    expect(config.RETELL_RECONCILE_POLL_MS).toBe(60_000);
    expect(config.RETELL_RECONCILE_AFTER_MS).toBe(60_000);
  });

  it("preserves absent and explicitly invalid line fields independently per binding", () => {
    const bindings = [
      {
        agentId: "agent_a",
        phoneNumber: "+15550001000",
        propertyId: "00000000-0000-4000-8000-000000000001",
      },
      {
        agentId: "agent_b",
        phoneNumber: "+15550002000",
        propertyId: "00000000-0000-4000-8000-000000000001",
        line: null,
      },
    ];
    const loaded = loadConfig({
      ...base,
      RETELL_BINDINGS: JSON.stringify(bindings),
    }).RETELL_BINDINGS;
    expect(Object.hasOwn(loaded[0] ?? {}, "line")).toBe(false);
    expect(Object.hasOwn(loaded[1] ?? {}, "line")).toBe(true);
    expect(loaded[1]?.line).toBeNull();
  });

  it("accepts a Retell cell that has no number bound yet", () => {
    const retell = {
      PUBLIC_BASE_URL: "https://x.example/",
      ANTHROPIC_API_KEY: "k",
      TELEPHONY_PROVIDER: "retell",
      RETELL_API_KEY: "account-key",
      RETELL_WEBSOCKET_SECRET: "a".repeat(40),
    };
    expect(loadConfig(retell).RETELL_BINDINGS).toEqual([]);
    expect(loadConfig({ ...retell, RETELL_BINDINGS: "[]" }).RETELL_BINDINGS).toEqual([]);
  });

  it("requires an explicit unique-local address and distinct port for the managed listener", () => {
    expect(loadConfig(base).MANAGED_PRIVATE_PORT).toBe(0);
    expect(loadConfig({ ...base, FLY_PRIVATE_IP: "fd00::1" }).MANAGED_PRIVATE_HOST).toBe("");
    expect(
      loadConfig({ ...base, FLY_PRIVATE_IP: "fd00::1", MANAGED_PRIVATE_PORT: "3001" })
        .MANAGED_PRIVATE_HOST,
    ).toBe("fd00::1");
    expect(
      loadConfig({ ...base, MANAGED_PRIVATE_HOST: "fd00::1", MANAGED_PRIVATE_PORT: "3001" })
        .MANAGED_PRIVATE_PORT,
    ).toBe(3001);
    for (const options of [
      { MANAGED_PRIVATE_HOST: "::", MANAGED_PRIVATE_PORT: "3001" },
      { MANAGED_PRIVATE_HOST: "::1", MANAGED_PRIVATE_PORT: "3001" },
      { MANAGED_PRIVATE_HOST: "2001:db8::1", MANAGED_PRIVATE_PORT: "3001" },
      { MANAGED_PRIVATE_HOST: "127.0.0.1", MANAGED_PRIVATE_PORT: "3001" },
      { MANAGED_PRIVATE_HOST: "fd00::1", MANAGED_PRIVATE_PORT: "3000" },
      { MANAGED_PRIVATE_HOST: "fd00::1" },
      { MANAGED_PRIVATE_PORT: "3001" },
      { FLY_PRIVATE_IP: "::", MANAGED_PRIVATE_PORT: "3001" },
      { FLY_PRIVATE_IP: "2001:db8::1", MANAGED_PRIVATE_PORT: "3001" },
    ])
      expect(() => loadConfig({ ...base, ...options })).toThrow("private listener requires");
  });
  it("applies defaults and strips trailing slash", () => {
    const c = loadConfig(base);
    expect(c.PORT).toBe(3000);
    expect(c.PUBLIC_BASE_URL).toBe("https://x.example");
    expect(c.TWILIO_VALIDATE_SIGNATURES).toBe(true);
    expect(c.RECORD_CALLS).toBe(false);
    expect(c.LOG_PRETTY).toBe(false);
    expect(c.VOICE_MODEL).toBe("claude-sonnet-5-5");
    expect(c.TRIAGE_MODEL).toBe("claude-opus-5-5");
  });
  it("allows independent voice and triage model overrides", () => {
    const voiceOverride = loadConfig({ ...base, VOICE_MODEL: "custom-voice-model" });
    expect(voiceOverride.VOICE_MODEL).toBe("custom-voice-model");
    expect(voiceOverride.TRIAGE_MODEL).toBe("claude-opus-5-5");

    const triageOverride = loadConfig({ ...base, TRIAGE_MODEL: "custom-triage-model" });
    expect(triageOverride.VOICE_MODEL).toBe("claude-sonnet-5-5");
    expect(triageOverride.TRIAGE_MODEL).toBe("custom-triage-model");
  });
  it.each(["VOICE_MODEL", "TRIAGE_MODEL"])("preserves configured %s model identifiers", (key) => {
    const value = "meta-llama/llama_4-maverick:free";
    expect(loadConfig({ ...base, [key]: value })[key as "VOICE_MODEL" | "TRIAGE_MODEL"]).toBe(
      value,
    );
    expect(
      loadConfig({ ...base, [key]: "openai/gpt-5.2:nitro:exacto" })[
        key as "VOICE_MODEL" | "TRIAGE_MODEL"
      ],
    ).toBe("openai/gpt-5.2:nitro:exacto");
    expect(
      loadConfig({ ...base, [key]: "~openai/gpt-terra-latest" })[
        key as "VOICE_MODEL" | "TRIAGE_MODEL"
      ],
    ).toBe("~openai/gpt-terra-latest");
    expect(
      loadConfig({ ...base, [key]: "a".repeat(65) })[key as "VOICE_MODEL" | "TRIAGE_MODEL"],
    ).toBe("a".repeat(65));
  });
  it("parses booleans", () => {
    expect(
      loadConfig({ ...base, TWILIO_VALIDATE_SIGNATURES: "false" }).TWILIO_VALIDATE_SIGNATURES,
    ).toBe(false);
    expect(loadConfig({ ...base, RECORD_CALLS: "1" }).RECORD_CALLS).toBe(true);
    expect(loadConfig({ ...base, LOG_PRETTY: "true" }).LOG_PRETTY).toBe(true);
  });
  it("never infers pretty logging from NODE_ENV", () => {
    expect(loadConfig({ ...base, NODE_ENV: "development" }).LOG_PRETTY).toBe(false);
  });
  it("names every missing variable", () => {
    expect(() => loadConfig({})).toThrow(/PUBLIC_BASE_URL.*ANTHROPIC_API_KEY/s);
  });
  it.each([
    ["anthropic", "ANTHROPIC_API_KEY", "claude-sonnet-5-5", "claude-opus-5-5"],
    ["openai", "OPENAI_API_KEY", "gpt-5-mini", "gpt-5"],
    [
      "openrouter",
      "OPENROUTER_API_KEY",
      "anthropic/claude-sonnet-5.5",
      "anthropic/claude-opus-5.5",
    ],
  ])(
    "validates only the selected %s key and selects its model defaults",
    (provider, key, voice, triage) => {
      const env = {
        ...base,
        ANTHROPIC_API_KEY: "",
        TANGERINE_LLM_PROVIDER: provider,
        [key]: "key",
      };
      const config = loadConfig(env);
      expect(config.VOICE_MODEL).toBe(voice);
      expect(config.TRIAGE_MODEL).toBe(triage);
      expect(() => loadConfig({ ...env, [key]: "  " })).toThrow(new RegExp(key));
      expect(loadConfig({ ...env, VOICE_MODEL: "custom", TRIAGE_MODEL: "other" }).VOICE_MODEL).toBe(
        "custom",
      );
      expect(
        loadConfig({ ...env, VOICE_MODEL: "custom", TRIAGE_MODEL: "other" }).TRIAGE_MODEL,
      ).toBe("other");
    },
  );
  it("rejects unknown providers and lets the CLI load without a provider key", () => {
    expect(() => loadConfig({ ...base, TANGERINE_LLM_PROVIDER: "unknown" })).toThrow(
      /TANGERINE_LLM_PROVIDER/,
    );
    expect(loadCliConfig({ TANGERINE_LLM_PROVIDER: "openrouter" }).OPENROUTER_API_KEY).toBe("");
  });
});

describe("loadDatabasePath", () => {
  it("needs only the database path, and defaults it", () => {
    expect(loadDatabasePath({ TANGERINE_DB_PATH: "/data/tangerine.db" })).toBe(
      "/data/tangerine.db",
    );
    expect(loadDatabasePath({})).toBe("/data/tangerine.db");
  });
  it("names the one missing variable and nothing else", () => {
    expect(() => loadDatabasePath({ TANGERINE_DB_PATH: "" })).toThrow(
      /^Invalid configuration: TANGERINE_DB_PATH: [^;]*$/,
    );
  });
});

describe("source link", () => {
  it("is unset when the environment does not set it", () => {
    const config = loadConfig(base);
    expect(config.SOURCE_URL).toBeUndefined();
    expect(loadConfig({ ...base, SOURCE_URL: "  " }).SOURCE_URL).toBeUndefined();
    expect(loadConfig({ ...base, SOURCE_URL: "" }).SOURCE_URL).toBeUndefined();
  });
  it("accepts an absolute https URL", () => {
    const config = loadConfig({ ...base, SOURCE_URL: "https://github.com/example/tangerine" });
    expect(config.SOURCE_URL).toBe("https://github.com/example/tangerine");
  });
  it("rejects anything that is not an absolute https URL", () => {
    for (const value of ["http://example.com", "/source", "javascript:alert(1)"]) {
      expect(() => loadConfig({ ...base, SOURCE_URL: value })).toThrow(
        /SOURCE_URL: must be an absolute HTTPS URL/,
      );
    }
  });
  it("ignores the retired marketing variables instead of rejecting them", () => {
    const config = loadConfig({
      ...base,
      MARKETING_REPO_URL: "not even a url",
      MARKETING_SIGNUP_URL: "http://example.com",
    });
    expect(config.SOURCE_URL).toBeUndefined();
    expect(config).not.toHaveProperty("MARKETING_REPO_URL");
  });
});

describe("interruption sensitivity", () => {
  it("is unset by default and accepts a number from 0 to 1", () => {
    expect(loadConfig(base).RETELL_INTERRUPTION_SENSITIVITY).toBeNull();
    expect(
      loadConfig({ ...base, RETELL_INTERRUPTION_SENSITIVITY: "" }).RETELL_INTERRUPTION_SENSITIVITY,
    ).toBeNull();
    for (const [raw, value] of [
      ["0", 0],
      [" 0.7 ", 0.7],
      [".5", 0.5],
      ["1", 1],
      ["1.0", 1],
    ] as const)
      expect(
        loadConfig({ ...base, RETELL_INTERRUPTION_SENSITIVITY: raw })
          .RETELL_INTERRUPTION_SENSITIVITY,
      ).toBe(value);
  });
  it.each(["1.01", "-0.1", "2", "high", "0.7x", "NaN", "Infinity", "0x1", "1e-1"])(
    "rejects %s",
    (raw) => {
      expect(() => loadConfig({ ...base, RETELL_INTERRUPTION_SENSITIVITY: raw })).toThrow(
        /RETELL_INTERRUPTION_SENSITIVITY: must be a number from 0 to 1/,
      );
    },
  );
});

describe("answer hedge lines", () => {
  it("is off by default and accepts only named lines", () => {
    expect(loadConfig(base).RETELL_ANSWER_HEDGE_LINES).toBeNull();
    expect(
      loadConfig({ ...base, RETELL_ANSWER_HEDGE_LINES: " front-desk,leasing " })
        .RETELL_ANSWER_HEDGE_LINES,
    ).toEqual(new Set(["front-desk", "leasing"]));
    expect(() => loadConfig({ ...base, RETELL_ANSWER_HEDGE_LINES: "all" })).toThrow(
      /RETELL_ANSWER_HEDGE_LINES/,
    );
  });
});

describe("answer hedge", () => {
  it("is off by default, turns on for every line, and refuses anything but a boolean", () => {
    expect(loadConfig(base).RETELL_ANSWER_HEDGE).toBe(false);
    expect(loadConfig({ ...base, RETELL_ANSWER_HEDGE: "true" }).RETELL_ANSWER_HEDGE).toBe(true);
    expect(loadConfig({ ...base, RETELL_ANSWER_HEDGE: "1" }).RETELL_ANSWER_HEDGE).toBe(true);
    expect(loadConfig({ ...base, RETELL_ANSWER_HEDGE: "false" }).RETELL_ANSWER_HEDGE).toBe(false);
    expect(loadConfig({ ...base, RETELL_ANSWER_HEDGE: "0" }).RETELL_ANSWER_HEDGE).toBe(false);
    for (const raw of ["all", "yes", "front-desk", ""])
      expect(() => loadConfig({ ...base, RETELL_ANSWER_HEDGE: raw })).toThrow(
        /RETELL_ANSWER_HEDGE:/,
      );
    const both = loadConfig({
      ...base,
      RETELL_ANSWER_HEDGE: "true",
      RETELL_ANSWER_HEDGE_LINES: "front-desk",
    });
    expect(both.RETELL_ANSWER_HEDGE).toBe(true);
    expect(both.RETELL_ANSWER_HEDGE_LINES).toEqual(new Set(["front-desk"]));
  });
});

describe("opening router", () => {
  it("is on by default and one switch turns it off for the whole cell", () => {
    expect(loadConfig(base).RETELL_OPENING_ROUTER).toBe(true);
    expect(loadConfig({ ...base, RETELL_OPENING_ROUTER: "false" }).RETELL_OPENING_ROUTER).toBe(
      false,
    );
    expect(loadConfig({ ...base, RETELL_OPENING_ROUTER: "0" }).RETELL_OPENING_ROUTER).toBe(false);
    expect(() => loadConfig({ ...base, RETELL_OPENING_ROUTER: "front-desk" })).toThrow(
      /RETELL_OPENING_ROUTER/,
    );
  });

  it("no longer reads a list of router lines or speculative lines", () => {
    const config = loadConfig({
      ...base,
      RETELL_OPENING_ROUTER_LINES: "front-desk",
      RETELL_SPECULATIVE_SWITCH_LINES: "all",
    });
    expect(config).not.toHaveProperty("RETELL_OPENING_ROUTER_LINES");
    expect(config).not.toHaveProperty("RETELL_SPECULATIVE_SWITCH_LINES");
  });

  it("asks the router only when the switch is on and the voice model is Anthropic's", () => {
    expect(asksOpeningRouter(loadConfig(base))).toBe(true);
    expect(asksOpeningRouter(loadConfig({ ...base, RETELL_OPENING_ROUTER: "false" }))).toBe(false);
    expect(
      asksOpeningRouter(
        loadConfig({ ...base, TANGERINE_LLM_PROVIDER: "openai", OPENAI_API_KEY: "test-key" }),
      ),
    ).toBe(false);
    const openrouter = { ...base, TANGERINE_LLM_PROVIDER: "openrouter", OPENROUTER_API_KEY: "k" };
    expect(asksOpeningRouter(loadConfig(openrouter))).toBe(true);
    expect(
      asksOpeningRouter(loadConfig({ ...openrouter, VOICE_MODEL: "anthropic/claude-opus-5.5" })),
    ).toBe(true);
    expect(asksOpeningRouter(loadConfig({ ...openrouter, VOICE_MODEL: "openai/gpt-5.1" }))).toBe(
      false,
    );
    expect(asksOpeningRouter(loadConfig({ ...openrouter, RETELL_OPENING_ROUTER: "false" }))).toBe(
      false,
    );
  });

  it("loads with another provider", () => {
    expect(
      loadConfig({
        ...base,
        TANGERINE_LLM_PROVIDER: "openai",
        OPENAI_API_KEY: "test-key",
      }).RETELL_OPENING_ROUTER,
    ).toBe(true);
  });
});
