import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RENTVINE_HOST } from "../fakes/rentvine.js";
import type { Scenario } from "./scenario.js";

export const WEBHOOK_HOST = "hooks.maplecourt.example";

export const needsFakesTls = (scenario: Scenario) =>
  scenario.routingCheckNumber !== undefined ||
  scenario.sendsMail === true ||
  scenario.controlPlane === true ||
  scenario.receivesWebhooks === true ||
  scenario.rentvine !== undefined;

export function createFakesTls(rentvine = false): string {
  const dir = mkdtempSync(join(tmpdir(), "verify-fakes-tls-"));
  try {
    writeFileSync(join(dir, "index"), "");
    writeFileSync(join(dir, "serial"), "01\n");
    writeFileSync(
      join(dir, "ca.cnf"),
      `[ca]\ndefault_ca=verify\n[verify]\ndatabase=index\nserial=serial\nnew_certs_dir=.\ndefault_md=sha256\npolicy=subject\n[subject]\ncommonName=supplied\n[server]\nsubjectAltName=DNS:fakes,DNS:${WEBHOOK_HOST}${rentvine ? `,DNS:${RENTVINE_HOST}` : ""}\nbasicConstraints=critical,CA:TRUE\n`,
    );
    const run = (...args: string[]) =>
      execFileSync("openssl", args, { cwd: dir, stdio: ["ignore", "ignore", "pipe"] });
    run(
      "req",
      "-new",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      "key.pem",
      "-out",
      "server.csr",
      "-subj",
      "/CN=fakes",
    );
    run(
      "ca",
      "-batch",
      "-selfsign",
      "-config",
      "ca.cnf",
      "-extensions",
      "server",
      "-keyfile",
      "key.pem",
      "-in",
      "server.csr",
      "-out",
      "cert.pem",
      "-notext",
      "-startdate",
      "20250101000000Z",
      "-enddate",
      "20350101000000Z",
    );
    chmodSync(join(dir, "cert.pem"), 0o644);
    return dir;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
