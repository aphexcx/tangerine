import { describe, expect, it } from "vitest";
import {
  API_KEY_PREFIX,
  generateApiKey,
  hashApiKey,
  LEGACY_API_KEY_PREFIXES,
} from "../../src/http/auth.js";

describe("api keys", () => {
  it("generates prefixed keys whose hash matches", () => {
    const { key, prefix, keyHash } = generateApiKey();
    expect(key.startsWith(API_KEY_PREFIX)).toBe(true);
    expect(prefix).toBe(key.slice(0, 12));
    expect(keyHash).toBe(hashApiKey(key));
    expect(keyHash).toMatch(/^[0-9a-f]{64}$/);
  });
  it("issues new keys under the Tangerine prefix, never a legacy one", () => {
    expect(API_KEY_PREFIX).toBe("tg_live_");
    expect(LEGACY_API_KEY_PREFIXES).toEqual(["ml_live_"]);
    const { key } = generateApiKey();
    for (const legacy of LEGACY_API_KEY_PREFIXES) expect(key.startsWith(legacy)).toBe(false);
  });
  it("generates unique keys", () => {
    expect(generateApiKey().key).not.toBe(generateApiKey().key);
  });
});
