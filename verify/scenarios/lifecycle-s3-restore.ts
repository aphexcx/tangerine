import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { FAKES_IN_NETWORK, PUBLIC_HOST, SECRETS, sendCellRequest } from "../lib/cell.js";
import { docker, dockerOk } from "../lib/docker.js";
import type { Scenario } from "../lib/scenario.js";

const storeImage =
  "versity/versitygw:v1.0.17@sha256:a13b9adbda0ea9d4b1d929e4bed327e4eccc18d13c23f7e5d192d987dde5651d";
const domain = "s3.verify.test";
const bucket = "verify-backups";
const accessKey = "verify-s3-key";
const secretKey = "verify-s3-secret";
const emptyWarning = `warning: no replica found for /data/tangerine.db in bucket ${bucket}; starting with an empty database`;
const listening = "http server listening";
const requestTimeout = () => AbortSignal.timeout(1_000);
const dockerTimeout = () => ({ signal: AbortSignal.timeout(15_000) });
const snapshotHasProperty = `
  scratch=$(mktemp -d)
  trap 'rm -rf "$scratch"' EXIT
  litestream restore -config /etc/litestream.yml -txid "$1" -o "$scratch/replica.db" /data/tangerine.db >&2
  node -e '
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    const hasTable = db.prepare("select 1 from sqlite_schema where name = ?").get("properties");
    console.log(Boolean(hasTable && db.prepare("select 1 from properties where name = ?").get(process.argv[2])));
    db.close();
  ' "$scratch/replica.db" "$2"
`;

function settledValue<T>(result: PromiseSettledResult<T>): T {
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

async function waitFor<T>(
  problem: string,
  timeout: number,
  probe: () => T | undefined | Promise<T | undefined>,
): Promise<T> {
  const deadline = performance.now() + timeout;
  do {
    const result = await probe();
    if (result !== undefined) return result;
    await delay(125);
  } while (performance.now() < deadline);
  throw new Error(`${problem} within ${timeout / 1_000} s`);
}

export const lifecycleS3Restore: Scenario = {
  name: "lifecycle-s3-restore",
  summary: "The shipped image restores from S3 onto a new volume and resumes replication.",
  proves: ["lifecycle.s3_restore"],
  async runStandalone({ harness, evidenceDir }) {
    const name = (stage: string) => `verify-s3-${harness.runId}-${stage}`;
    const label = `verify-run=${harness.runId}`;
    const store = name("store");
    const storeDir = join(evidenceDir, "data", "s3");
    const prefix = join(storeDir, bucket, "tangerine");
    mkdirSync(join(storeDir, bucket), { recursive: true });
    const containers = new Set([store]);
    const run = (args: string[]) => dockerOk(args, dockerTimeout());
    const logs = async (container: string) => {
      const result = await docker(["logs", container], dockerTimeout());
      return result.stdout + result.stderr;
    };
    const inspect = async (container: string) => {
      const [status, exitCode, ip] = (
        await run([
          "inspect",
          "-f",
          `{{.State.Status}} {{.State.ExitCode}} {{(index .NetworkSettings.Networks "${harness.network}").IPAddress}}`,
          container,
        ])
      )
        .trim()
        .split(/\s+/);
      return { status, exitCode: Number(exitCode), ip };
    };
    const readiness = async (ip: string | undefined) => {
      if (!ip || !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return false;
      const response = await sendCellRequest(
        `http://${ip}:3000/readyz`,
        "GET",
        {},
        undefined,
        requestTimeout(),
      ).catch(() => undefined);
      return response?.status === 200;
    };
    const ready = async (container: string, stage: string) => {
      const { ip, status, exitCode } = await inspect(container);
      if (status === "exited")
        throw new Error(`${stage} exited ${exitCode}: ${(await logs(container)).slice(-1_500)}`);
      assert(ip, `${stage} has no network address`);
      return waitFor(`${stage} did not answer /readyz`, 25_000, async () =>
        (await readiness(ip)) ? ip : undefined,
      );
    };
    const boot = async (stage: string, { port = 8333, secret = secretKey } = {}) => {
      const container = name(stage);
      containers.add(container);
      const env = {
        PUBLIC_BASE_URL: `https://${PUBLIC_HOST}`,
        ANTHROPIC_API_KEY: SECRETS.modelKey,
        ANTHROPIC_BASE_URL: FAKES_IN_NETWORK,
        TELEPHONY_PROVIDER: "retell",
        RETELL_API_KEY: SECRETS.retellKey,
        RETELL_BASE_URL: FAKES_IN_NETWORK,
        RETELL_WEBSOCKET_SECRET: SECRETS.socketSecret,
        LITESTREAM_S3_BUCKET: bucket,
        LITESTREAM_S3_REGION: "auto",
        LITESTREAM_S3_ENDPOINT: `http://${domain}:${port}`,
        LITESTREAM_ACCESS_KEY_ID: accessKey,
        LITESTREAM_SECRET_ACCESS_KEY: secret,
      };
      await run([
        "run",
        "-d",
        "--pull=never",
        "--label",
        label,
        "--name",
        container,
        "--network",
        harness.network,
        "-v",
        "/data",
        ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
        harness.image,
      ]);
      return container;
    };
    const refused = async (stage: string, container: string, expectedError: RegExp) => {
      const result = await dockerOk(["wait", container], {
        signal: AbortSignal.timeout(22_000),
      }).catch((error) => {
        throw new Error(`${stage} did not exit within 22 s: ${error.message}`, { cause: error });
      });
      const output = await logs(container);
      const exitCode = Number(result.trim());
      assert(exitCode > 0, `${stage} did not exit non-zero: ${output}`);
      assert(!output.includes(emptyWarning), `${stage} attempted to start with an empty database`);
      assert(!output.includes(listening), `${stage} started serving`);
      assert.match(output, expectedError, `${stage} failed for the wrong reason`);
      return exitCode;
    };
    const ltxObjects = (dir: string, recursive = false) => {
      if (!existsSync(dir)) return [];
      return readdirSync(dir, { withFileTypes: true, recursive })
        .filter((entry) => entry.isFile() && /^[0-9a-f]{16}-[0-9a-f]{16}\.ltx$/.test(entry.name))
        .map((entry) => join(entry.parentPath, entry.name))
        .sort();
    };
    const latestUpload = () => ltxObjects(join(prefix, "0000")).at(-1);
    const waitForPropertyUpload = (container: string, property: string, previous: string) => {
      let checked = previous;
      return waitFor(`no new S3 upload containing ${property}`, 18_000, async () => {
        const latest = latestUpload();
        if (!latest || latest <= checked) return;
        checked = latest;
        const uploadedAt = statSync(latest).mtimeMs;
        const txid = basename(latest, ".ltx").slice(17);
        const found = await run([
          "exec",
          container,
          "sh",
          "-ec",
          snapshotHasProperty,
          "sh",
          txid,
          property,
        ]);
        if (found.trim() === "true") return { latest, uploadedAt };
      });
    };
    let apiKey = "";
    const properties = async (ip: string, property?: string) => {
      const response = await sendCellRequest(
        `http://${ip}:3000/v1/properties`,
        property ? "POST" : "GET",
        { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        property &&
          JSON.stringify({ name: property, address: "100 Example Street", timezone: "UTC" }),
        requestTimeout(),
      );
      assert.equal(response.status, property ? 201 : 200, response.text);
      if (property) return [];
      const { items } = JSON.parse(response.text) as { items: { id: string; name: string }[] };
      return items.map(({ name }) => name).sort();
    };
    const saveLogs = async (container: string) => {
      writeFileSync(
        join(evidenceDir, `${container.slice(name("").length)}.log`),
        await logs(container),
      );
    };
    try {
      await dockerOk(
        [
          "run",
          "-d",
          "--pull=missing",
          "--label",
          label,
          "--name",
          store,
          "--network",
          harness.network,
          "--network-alias",
          domain,
          "--network-alias",
          `${bucket}.${domain}`,
          "--user",
          `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
          "-v",
          `${storeDir}:/store`,
          "-e",
          `ROOT_ACCESS_KEY=${accessKey}`,
          "-e",
          `ROOT_SECRET_KEY=${secretKey}`,
          storeImage,
          "--port",
          ":8333",
          "--region",
          "auto",
          "--virtual-domain",
          domain,
          "posix",
          "/store",
        ],
        { signal: AbortSignal.timeout(60_000) },
      );
      const { ip: storeIp } = await inspect(store);
      assert(storeIp, "S3 store has no network address");
      await waitFor("S3 store did not answer HTTP", 10_000, async () => {
        const response = await sendCellRequest(
          `http://${storeIp}:8333/`,
          "GET",
          { host: domain },
          undefined,
          requestTimeout(),
        ).catch(() => undefined);
        return response ? true : undefined;
      });
      assert.deepEqual(readdirSync(join(storeDir, bucket)), [], "the bucket must start empty");

      const first = await boot("first");
      const firstIp = await ready(first, "first boot");
      const firstLogs = await logs(first);
      assert.equal(firstLogs.split("\n").filter((line) => line === emptyWarning).length, 1);
      apiKey = (
        JSON.parse(
          await run([
            "exec",
            first,
            "sh",
            "-ec",
            "node dist/cli.js bootstrap --name 'Restore Drill' --output-file /tmp/bootstrap.json >/dev/null && cat /tmp/bootstrap.json",
          ]),
        ) as {
          apiKey: string;
        }
      ).apiKey;
      const initial = await waitFor("no initial S3 L0 upload", 16_000, latestUpload);
      const initiallyUploadedAt = statSync(initial).mtimeMs;
      await properties(firstIp, "Maple Court");
      await properties(firstIp, "Birch Court");
      const written = Date.now();
      const beforeLoss = await waitForPropertyUpload(first, "Birch Court", initial);
      const lagSeconds = (beforeLoss.uploadedAt - written) / 1_000;
      const intervalSeconds = (beforeLoss.uploadedAt - initiallyUploadedAt) / 1_000;
      console.log(
        `  S3 upload appeared ${lagSeconds.toFixed(2)} s after the write, ${intervalSeconds.toFixed(2)} s after the preceding upload`,
      );

      const [recovery, denied, unreachable] = await Promise.allSettled([
        (async () => {
          await saveLogs(first);
          await run(["rm", "-fv", first]);
          containers.delete(first);
          const restored = await boot("restored");
          const restoredIp = await ready(restored, "restore after volume loss");
          assert(
            !(await logs(restored)).includes(emptyWarning),
            "restore emitted the first-boot warning",
          );
          const restoredProperties = await properties(restoredIp);
          assert.deepEqual(restoredProperties, ["Birch Court", "Maple Court"]);

          await properties(restoredIp, "Cedar Court");
          await waitForPropertyUpload(restored, "Cedar Court", beforeLoss.latest);
          const resumed = await properties(restoredIp);
          assert.deepEqual(resumed, ["Birch Court", "Cedar Court", "Maple Court"]);
          await run(["kill", restored]);
          return { restored, restoredProperties, resumed };
        })(),
        (async () =>
          refused(
            "S3 403",
            await boot("denied", { secret: "rejected-secret" }),
            /StatusCode: 403/,
          ))(),
        (async () =>
          refused(
            "unreachable S3",
            await boot("unreachable", { port: 1 }),
            /connection refused/,
          ))(),
      ]);
      const { restored, restoredProperties, resumed } = settledValue(recovery);
      const deniedExit = settledValue(denied);
      const unreachableExit = settledValue(unreachable);

      const objects = ltxObjects(prefix, true);
      assert(objects.length > 0, "there are no S3 replica objects to damage");
      for (const object of objects) writeFileSync(object, "damaged LTX replica");
      const damagedExit = await refused(
        "damaged replica",
        await boot("damaged"),
        /invalid ltx file/,
      );
      await run(["start", restored]);
      const existingIp = await ready(
        restored,
        "boot with an existing database and damaged replica",
      );
      const existing = await properties(existingIp);
      assert.deepEqual(existing, resumed);
      assert(
        !(await logs(restored)).includes(emptyWarning),
        "existing database emitted the first-boot warning",
      );

      assert(
        intervalSeconds >= 6 && intervalSeconds <= 14 && lagSeconds <= 14,
        `expected S3 uploads about 10 s apart, observed ${intervalSeconds.toFixed(2)} s between uploads and ${lagSeconds.toFixed(2)} s after the write`,
      );
      assert.match(firstLogs, /replicating to.*sync-interval=10s\b/);
      return {
        firstBootWarningCount: 1,
        restoredProperties,
        resumed,
        existing,
        damagedExit,
        deniedExit,
        unreachableExit,
      };
    } finally {
      await Promise.allSettled([...containers].map(saveLogs));
      await docker(["rm", "-fv", ...containers], dockerTimeout());
    }
  },
};
