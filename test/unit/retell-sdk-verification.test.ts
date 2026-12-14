import { Retell } from "retell-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyRetellSignature } from "../../src/retell/auth.js";

const key = "test-webhook-badged-key";
const now = 1_793_761_200_000;
afterEach(() => vi.useRealTimers());

describe("Retell SDK 6.2.17 webhook conformance", () => {
  it.each([
    '{"event":"call_started"}',
    '{ "event": "call_ended", "text": "résident 🛠" }\r\n',
    '{"text":"\\u00e9\\nquoted"}',
  ])("accepts the SDK signature over unchanged raw UTF-8 bytes (%s)", async (body) => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const signature = await Retell.sign(body, key);
    expect(signature).toMatch(new RegExp(`^v=${now},d=[a-f0-9]{64}$`));
    expect(await Retell.verify(body, key, signature)).toBe(true);
    expect(verifyRetellSignature(Buffer.from(body), key, signature)).toBe(true);
    for (const [changedBody, changedKey] of [
      [`${body} `, key],
      [body, "wrong-key"],
    ]) {
      expect(await Retell.verify(changedBody ?? "", changedKey ?? "", signature)).toBe(false);
      expect(
        verifyRetellSignature(Buffer.from(changedBody ?? ""), changedKey ?? "", signature),
      ).toBe(false);
    }
  });

  it.each([-300_001, -300_000, 300_000, 300_001])(
    "matches the SDK's millisecond freshness window at offset %s",
    async (offset) => {
      vi.useFakeTimers();
      vi.setSystemTime(now + offset);
      const body = "{}";
      const signature = await Retell.sign(body, key);
      vi.setSystemTime(now);
      const accepted = Math.abs(offset) <= 300_000;
      expect(await Retell.verify(body, key, signature)).toBe(accepted);
      expect(verifyRetellSignature(Buffer.from(body), key, signature)).toBe(accepted);
    },
  );

  it("rejects seconds timestamps, malformed digests and reordered headers like the SDK", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Math.floor(now / 1000));
    const body = "{}";
    const seconds = await Retell.sign(body, key);
    vi.setSystemTime(now);
    for (const signature of [
      seconds,
      "v=bad,d=00",
      `v=${now},d=xyz`,
      `d=${"0".repeat(64)},v=${now}`,
      `v=${now}, d=${"0".repeat(64)}`,
    ]) {
      expect(await Retell.verify(body, key, signature)).toBe(false);
      expect(verifyRetellSignature(Buffer.from(body), key, signature)).toBe(false);
    }
  });

  it("verifies the original body, not parsed-and-reserialized JSON", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const raw = '{ "event" : "call_ended" }\n';
    const signature = await Retell.sign(raw, key);
    const rewritten = JSON.stringify(JSON.parse(raw));
    expect(verifyRetellSignature(Buffer.from(raw), key, signature)).toBe(true);
    expect(await Retell.verify(rewritten, key, signature)).toBe(false);
    expect(verifyRetellSignature(Buffer.from(rewritten), key, signature)).toBe(false);
  });
});
