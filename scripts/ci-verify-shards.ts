import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { canonical, digest } from "../verify/lib/digest.js";
import { SCENARIOS } from "../verify/scenarios/index.js";

const shardCount = 4;
const repeat = 2;
const timings = new Map(
  [
    [
      10,
      "otlp-operation voice-request-status voice-emergency-property voice-emergency-transfer voice-document-answers voice-availability voice-legacy-maintenance sms-conversation web-chat-conversation lifecycle-restore-drill voice-custom-transfer api-organization notification-email",
    ],
    [
      15,
      "voice-report-repair voice-emergency-life-safety voice-leasing-inquiry voice-shared-number-leads voice-tours voice-call-reconciliation voice-answer-hedge lifecycle-upgrade lifecycle-rollback api-property api-unit api-resident api-reports api-numbers api-listing api-property-facts api-tour-booking api-tour-calendar api-resident-import api-documents api-lines api-pms-current api-notifications apikey-managed-control-plane",
    ],
    [
      20,
      "operation-audit voice-office-message api-webhooks api-triage cli-schema api-leads api-work-orders apikey-property-scope",
    ],
    [25, "pms-key-config api-events cli-doctor"],
    [30, "cli-apikey-lifecycle"],
    [35, "api-pms-lifecycle lifecycle-s3-restore"],
    [45, "cli-backup http-body-limits"],
    [50, "cli-organization"],
  ].flatMap(([seconds, names]) =>
    String(names)
      .split(" ")
      .map((name) => [name, Number(seconds)] as const),
  ),
);

export function plan(registry: readonly { name: string }[]) {
  const names = registry.map(({ name }) => name);
  assert(
    names.every((name) => /^[a-z0-9][a-z0-9-]*$/.test(name)),
    "Invalid Verify scenario name",
  );
  assert.equal(new Set(names).size, names.length, "Duplicate Verify scenario name");
  const longestFirst = names
    .map((name) => ({ name, seconds: timings.get(name) ?? 25 }))
    .sort((a, b) => b.seconds - a.seconds);
  const shards = Array.from({ length: shardCount }, () => ({
    seconds: 0,
    names: new Set<string>(),
  }));
  for (const { name, seconds } of longestFirst) {
    const shard = shards.reduce((a, b) => (a.seconds <= b.seconds ? a : b));
    shard.seconds += seconds;
    shard.names.add(name);
  }
  return shards.map((shard) => {
    assert(shard.names.size, "Empty Verify shard");
    return names.filter((name) => shard.names.has(name));
  });
}

interface VerifyReport {
  commit: string;
  imageId: string;
  rounds: number;
  deterministic: boolean;
  digest: string;
  roundDigests: string[];
  scenarios: { name: string; ok: boolean; digest: string }[];
}

export function validateReport(
  report: VerifyReport,
  names: string[],
  commit: string,
  imageId: string,
) {
  const isDigest = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
  assert.equal(report.commit, commit, "Verify report is from a different checkout");
  assert.equal(report.imageId, imageId, "Verify report is not for the image built by CI");
  assert.equal(report.rounds, repeat, "Wrong Verify repeat count");
  assert.equal(report.deterministic, true, "Verify report is not deterministic");
  assert(isDigest(report.digest), "Missing Verify digest");
  assert.deepEqual(
    report.roundDigests,
    Array.from({ length: repeat }, () => report.digest),
    "Verify round digests do not match",
  );
  assert.deepEqual(
    report.scenarios.map(({ name }) => name),
    names,
    "Verify shard ran the wrong scenarios",
  );
  for (const { name, ok, digest } of report.scenarios) {
    assert.equal(ok, true, `Verify scenario ${name} did not pass`);
    assert(isDigest(digest), `Missing Verify digest for ${name}`);
  }
  const results = report.scenarios.map(({ name, ok, digest }) => ({ name, ok, digest }));
  assert.equal(
    digest(canonical(results)),
    report.digest,
    "Verify scenario digests do not match the round digest",
  );
}

export function requireReports(
  directory: string,
  shards: string[][],
  commit: string,
  imageId: string,
  checksums: readonly (string | undefined)[],
) {
  for (const [index, names] of shards.entries()) {
    const artifact = `verify-shard-report-${index + 1}`;
    const path = join(directory, artifact, "verify-shard-report.json");
    const report = readFileSync(path);
    assert.equal(
      createHash("sha256").update(report).digest("hex"),
      checksums[index],
      `${artifact}: Verify report checksum mismatch`,
    );
    validateReport(JSON.parse(report.toString("utf8")), names, commit, imageId);
    console.log(
      `${artifact}: ${names.length} passing scenarios with matching digests across ${repeat} rounds`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, arg] = process.argv.slice(2);
  const shards = plan(SCENARIOS);
  const commit = process.env.GITHUB_SHA;
  const imageId = process.env.VERIFY_IMAGE_ID;
  assert(commit && /^[a-f0-9]{40}$/.test(commit), "Expected GITHUB_SHA from the workflow");
  assert(
    imageId && /^sha256:[a-f0-9]{64}$/.test(imageId),
    "Expected VERIFY_IMAGE_ID from the build",
  );
  if (command === "run") {
    const names = shards.find((_, index) => String(index + 1) === arg);
    assert(names, "Invalid Verify shard");
    console.log(`Verify shard ${arg}: ${names.join(", ")}`);
    const result = spawnSync("pnpm", ["verify", "run", ...names, "--repeat", String(repeat)], {
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `Verify shard ${arg} failed`);
    const root = "verify-results";
    const [dir, ...extra] = readdirSync(root);
    assert(dir && extra.length === 0, "Expected exactly one Verify run directory");
    const path = join(root, dir, "report.json");
    validateReport(JSON.parse(readFileSync(path, "utf8")), names, commit, imageId);
    copyFileSync(path, "verify-shard-report.json");
  } else if (command === "check" && arg) {
    const checksums = shards.map((_, index) => process.env[`VERIFY_SHARD_${index + 1}_SHA`]);
    requireReports(arg, shards, commit, imageId, checksums);
  } else {
    throw new Error("Expected run <shard> or check <reports directory>");
  }
}
