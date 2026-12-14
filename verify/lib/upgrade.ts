import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerOk } from "./docker.js";

export const UPGRADE_BASELINE: string | null = null;
export const UPGRADE_IMAGE: string | null = UPGRADE_BASELINE
  ? `tangerine:verify-upgrade-${UPGRADE_BASELINE}`
  : null;

export async function prepareUpgradeImage(repo: string): Promise<string | null> {
  const baseline = UPGRADE_BASELINE;
  const image = UPGRADE_IMAGE;
  if (!baseline || !image) return null;
  const scratch = mkdtempSync(join(tmpdir(), "verify-upgrade-"));
  try {
    const archive = join(scratch, "source.tar");
    execFileSync("git", ["archive", "--output", archive, baseline], { cwd: repo });
    execFileSync("tar", ["-xf", archive, "-C", scratch]);
    rmSync(archive);
    await dockerOk([
      "build",
      "--platform",
      "linux/amd64",
      "--build-arg",
      `GIT_COMMIT=${baseline}`,
      "-t",
      image,
      scratch,
    ]);
    return image;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
