import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { readCredentialFile } from "../../src/cli/credential-file.js";

const swaps = vi.hoisted(() => ({
  beforeOpen: undefined as (() => void) | undefined,
  afterOpen: undefined as (() => void) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const before = swaps.beforeOpen;
      swaps.beforeOpen = undefined;
      before?.();
      const fd = actual.openSync(...args);
      const after = swaps.afterOpen;
      swaps.afterOpen = undefined;
      after?.();
      return fd;
    },
  };
});

const dir = mkdtempSync(join(tmpdir(), "tangerine-credential-swap-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function file(name: string, contents: unknown, mode: number): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(contents));
  chmodSync(path, mode);
  return path;
}

describe("readCredentialFile", () => {
  it("checks the mode of the file it opened, even when the path is replaced after opening", () => {
    const path = file("credential.json", { secret: "readable by others" }, 0o644);
    const replacement = file("replacement.json", { secret: "private" }, 0o600);
    swaps.afterOpen = () => renameSync(replacement, path);
    expect(() => readCredentialFile(path)).toThrow(/mode 0644/);
  });

  it("checks the mode of the file it opened, even when the path was replaced just before opening", () => {
    const path = file("checked.json", { secret: "private" }, 0o600);
    const replacement = file("swapped-in.json", { secret: "readable by others" }, 0o644);
    swaps.beforeOpen = () => renameSync(replacement, path);
    expect(() => readCredentialFile(path)).toThrow(/mode 0644/);
  });
});
