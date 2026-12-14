import { chmodSync, lstatSync, mkdirSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

function hasPrivateAncestry(path: string): boolean {
  try {
    for (let component = path; ; component = dirname(component)) {
      const stat = lstatSync(component);
      if (
        !stat.isDirectory() ||
        (stat.mode & 0o022) !== 0 ||
        (stat.uid !== 0 && stat.uid !== process.getuid?.())
      )
        return false;
      if (dirname(component) === component) return true;
    }
  } catch {
    return false;
  }
}

const BASES: (() => string)[] = [
  homedir,
  () => {
    const cache = join(REPO_ROOT, "node_modules", ".cache");
    mkdirSync(cache, { recursive: true });
    return cache;
  },
  tmpdir,
];

export function makePrivateDir(prefix: string): string {
  for (const base of BASES) {
    const parent = base();
    if (!hasPrivateAncestry(parent)) continue;
    const dir = mkdtempSync(join(parent, prefix));
    chmodSync(dir, 0o700);
    return dir;
  }
  throw new Error(
    "No private directory available: every candidate sits under a folder that group or others can write to.",
  );
}
