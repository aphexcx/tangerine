import { readFileSync } from "node:fs";
import type { Config } from "./config.js";

let cachedVersion: string | undefined;

export function packageVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: unknown;
    };
    cachedVersion =
      typeof pkg.version === "string" && pkg.version.length > 0 ? pkg.version : "unknown";
  } catch {
    cachedVersion = "unknown";
  }
  return cachedVersion;
}

export type BuildInfo = { version: string; commit: string; builtAt: string | null };

export function buildInfo(config: Pick<Config, "GIT_COMMIT" | "BUILT_AT">): BuildInfo {
  return {
    version: packageVersion(),
    commit: config.GIT_COMMIT || "unknown",
    builtAt: config.BUILT_AT || null,
  };
}
