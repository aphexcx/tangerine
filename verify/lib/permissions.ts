import { chmodSync } from "node:fs";
import { join } from "node:path";

export function prepareFaketimeAssets(directory: string): void {
  chmodSync(join(directory, "libfaketime.so.1"), 0o644);
  chmodSync(directory, 0o755);
}
