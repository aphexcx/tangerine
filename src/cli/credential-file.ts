import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { UsageError } from "./operations.js";

const FORBIDDEN_MODE = 0o037;

const MAX_CREDENTIAL_BYTES = 64 * 1024;

function octal(mode: number): string {
  return mode.toString(8).padStart(4, "0");
}

function errorCode(err: unknown): string {
  return typeof err === "object" && err !== null && "code" in err ? String(err.code) : "error";
}

export function readCredentialFile(path: string): unknown {
  let raw: string;
  try {
    const fd = openSync(path, constants.O_RDONLY);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new UsageError(`--credential-file ${path} is not a regular file`);
      const mode = stat.mode & 0o777;
      if (mode & FORBIDDEN_MODE) {
        throw new UsageError(
          `--credential-file ${path} is mode ${octal(mode)}; it must be 0600, or 0640 when a group has to read it`,
        );
      }
      if (stat.size > MAX_CREDENTIAL_BYTES) {
        throw new UsageError(`--credential-file ${path} is larger than 64 KiB`);
      }
      raw = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (err instanceof UsageError) throw err;
    throw new UsageError(`cannot read --credential-file ${path} (${errorCode(err)})`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new UsageError(`--credential-file ${path} is not valid JSON`);
  }
}
