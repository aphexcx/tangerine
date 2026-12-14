import * as fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

const readFileSync = vi.mocked(fs.readFileSync);

async function freshPackageVersion(): Promise<() => string> {
  vi.resetModules();
  return (await import("../../src/version.js")).packageVersion;
}

afterEach(() => {
  readFileSync.mockClear();
});

describe("packageVersion", () => {
  it("reads the version from package.json, and reads the file once", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const expected = (
      JSON.parse(actual.readFileSync("package.json", "utf8")) as { version: string }
    ).version;
    const packageVersion = await freshPackageVersion();
    expect(packageVersion()).toBe(expected);
    expect(packageVersion()).toBe(expected);
    const reads = readFileSync.mock.calls.filter(([path]) => String(path).endsWith("package.json"));
    expect(reads).toHaveLength(1);
  });

  it("finds package.json in the image, copied beside dist where the build reads it", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const finalStage =
      actual
        .readFileSync("Dockerfile", "utf8")
        .split(/^FROM /m)
        .at(-1) ?? "";
    const workdir = finalStage.match(/^WORKDIR (\S+)$/m)?.[1];
    const copies = [...finalStage.matchAll(/^COPY (?:--from=\S+ )?(\S+) (\S+)$/gm)].map(
      ([, from, to]) => [from, to],
    );
    expect(workdir).toBe("/app");
    expect(copies).toContainEqual(["/app/dist", "./dist"]);
    expect(copies).toContainEqual(["package.json", "./"]);
  });

  it("answers unknown when package.json cannot be read", async () => {
    readFileSync.mockImplementationOnce(() => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    const packageVersion = await freshPackageVersion();
    expect(packageVersion()).toBe("unknown");
  });

  it("answers unknown when package.json names no version", async () => {
    readFileSync.mockImplementationOnce(() => "{}");
    const packageVersion = await freshPackageVersion();
    expect(packageVersion()).toBe("unknown");
  });
});
