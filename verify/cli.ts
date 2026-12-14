import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { coverage } from "./lib/coverage.js";
import { canonical, digest } from "./lib/digest.js";
import { docker } from "./lib/docker.js";
import { needsFakesTls } from "./lib/fakes-tls.js";
import { fixtureProblems } from "./lib/fixtures.js";
import { replayPlan, selectScenarios } from "./lib/replay-plan.js";
import {
  buildFakesImage,
  FAKES_IMAGE,
  FIXTURE_DIR,
  openHarness,
  REPO,
  type RunOptions,
  runScenario,
  type ScenarioResult,
} from "./lib/run.js";
import { prepareUpgradeImage } from "./lib/upgrade.js";
import { RELEASE_SCENARIOS, SCENARIOS } from "./scenarios/index.js";

const USAGE = `usage: pnpm verify <command>

  doctor                     read-only check of docker, the image and the hermetic preconditions
  list                       every scenario and the capabilities it proves
  prepare-upgrade            build the pinned upgrade baseline from local Git history, if one is pinned
  run [scenario ...]         run scenarios against the built image, hermetically
      --image <ref>          image to drive (default tangerine:verify)
      --repeat <n>           run the selection n times and require identical digests
  coverage                   fail when a capability in the feature map has no scenario
  record <scenario>          refresh model fixtures against Anthropic; never in CI
      --max-spend <usd>      hard cap for this recording session (required)

Build the image first: docker build --platform linux/amd64 --build-arg GIT_COMMIT=$(git rev-parse HEAD) -t tangerine:verify .`;

function commit(): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO }).toString().trim();
  } catch {
    return "unknown";
  }
}

async function imageId(image: string): Promise<string | null> {
  const result = await docker(["image", "inspect", "--format", "{{.Id}}", image]);
  return result.code === 0 ? result.stdout.trim() : null;
}

async function run(names: string[], flags: { image: string; repeat: number }): Promise<number> {
  const { scenarios, topology } = replayPlan(names);
  const image = await imageId(flags.image);
  if (!image) throw new Error(`image ${flags.image} not found; build it first`);
  const runId = new Date().toISOString().replace(/[:.]/g, "-");
  const resultsDir = join(REPO, "verify-results", runId);
  const options: RunOptions = {
    image: flags.image,
    mode: "replay",
    maxSpendUsd: 0,
    resultsDir,
    ...topology,
  };
  const harness = await openHarness(options);
  const rounds: { digest: string; results: ScenarioResult[] }[] = [];
  try {
    for (let round = 1; round <= flags.repeat; round++) {
      const results: ScenarioResult[] = [];
      for (const scenario of scenarios) {
        const result = await runScenario(harness, scenario, {
          ...options,
          resultsDir: join(resultsDir, `round-${round}`),
        });
        results.push(result);
        console.log(
          (result.ok ? "pass " : "FAIL ") +
            scenario.name +
            " " +
            result.durationMs +
            " ms" +
            (result.ok ? ` ${result.digest?.slice(0, 12)}` : `\n  ${result.error}`),
        );
      }
      const roundDigest = digest(
        canonical(results.map((r) => ({ name: r.name, ok: r.ok, digest: r.digest }))),
      );
      rounds.push({ digest: roundDigest, results });
      if (flags.repeat > 1) console.log(`round ${round} digest ${roundDigest}`);
    }
  } finally {
    await harness.close();
  }
  const failed = rounds.some((r) => r.results.some((s) => !s.ok));
  const digests = new Set(rounds.map((r) => r.digest));
  const report = {
    commit: commit(),
    image: flags.image,
    imageId: image,
    rounds: rounds.length,
    deterministic: digests.size === 1,
    digest: rounds[0]?.digest ?? null,
    scenarios: rounds[0]?.results ?? [],
    roundDigests: rounds.map((r) => r.digest),
  };
  mkdirSync(resultsDir, { recursive: true });
  writeFileSync(join(resultsDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`report ${join(resultsDir, "report.json")}`);
  if (failed) return 1;
  if (digests.size !== 1) {
    console.log(
      "FAIL nondeterministic: " +
        digests.size +
        " distinct digests in " +
        rounds.length +
        " rounds",
    );
    return 1;
  }
  console.log(
    `ok ${scenarios.length} scenarios x ${rounds.length} rounds, digest ${report.digest}`,
  );
  return 0;
}

async function record(
  name: string | undefined,
  flags: { image: string; maxSpend: number },
): Promise<number> {
  if (process.env.CI) throw new Error("record never runs in CI");
  if (!name) throw new Error("record needs a scenario name");
  if (!(Number.isFinite(flags.maxSpend) && flags.maxSpend > 0 && flags.maxSpend < 5))
    throw new Error("record needs --max-spend <usd>, above 0 and below 5");
  if (!process.env.ANTHROPIC_API_KEY)
    throw new Error("record needs ANTHROPIC_API_KEY in the environment");
  const [scenario] = selectScenarios([name]);
  if (!scenario) return 1;
  if (!(await imageId(flags.image)))
    throw new Error(`image ${flags.image} not found; build it first`);
  const resultsDir = join(
    REPO,
    "verify-results",
    `record-${new Date().toISOString().replace(/[:.]/g, "-")}`,
  );
  process.env.VERIFY_RECORD_KEY = process.env.ANTHROPIC_API_KEY;
  const options: RunOptions = {
    image: flags.image,
    mode: "record",
    maxSpendUsd: flags.maxSpend,
    resultsDir,
    fakesTls: needsFakesTls(scenario),
    rentvine: scenario.rentvine !== undefined,
    webhookNetwork: scenario.receivesWebhooks === true,
    managedNetwork: scenario.managedListener === true,
  };
  const harness = await openHarness(options);
  let spent = 0;
  try {
    for (let pass = 1; pass <= 15; pass++) {
      const result = await runScenario(harness, scenario, {
        ...options,
        maxSpendUsd: flags.maxSpend - spent,
        resultsDir: join(resultsDir, `pass-${pass}`),
      });
      spent += result.spentUsd ?? 0;
      console.log(
        "pass " +
          pass +
          ": forwarded " +
          (result.recorded ?? 0) +
          ", spent $" +
          spent.toFixed(4) +
          (result.ok ? "" : `, failed: ${result.error}`),
      );
      if ((result.recorded ?? 0) === 0) {
        console.log(
          `${(result.ok ? "recorded " : "FAIL ") + scenario.name} total $${spent.toFixed(4)}`,
        );
        return result.ok ? 0 : 1;
      }
    }
    console.log(`FAIL ${scenario.name} did not converge in 15 passes, total $${spent.toFixed(4)}`);
    return 1;
  } finally {
    delete process.env.VERIFY_RECORD_KEY;
    await harness.close();
  }
}

async function doctor(image: string): Promise<number> {
  const checks: [string, () => Promise<string | null>][] = [
    [
      "docker answers",
      async () =>
        (await docker(["version", "--format", "{{.Server.Version}}"])).code === 0
          ? null
          : "docker is not reachable",
    ],
    [
      "node matches the engines field",
      async () =>
        process.versions.node.startsWith("24.") ? null : `node ${process.versions.node} is not 24`,
    ],
    [
      `image ${image} exists`,
      async () =>
        (await imageId(image))
          ? null
          : `build it: docker build --platform linux/amd64 --build-arg GIT_COMMIT=$(git rev-parse HEAD) -t ${image} .`,
    ],
    [
      "image runs as a non-root user",
      async () => {
        const result = await docker([
          "run",
          "--rm",
          "--network",
          "none",
          "--entrypoint",
          "id",
          image,
          "-u",
        ]);
        return result.code === 0 && result.stdout.trim() !== "0"
          ? null
          : "the image user is root or the image does not start";
      },
    ],
    [
      "fakes image builds",
      async () => {
        await buildFakesImage();
        return (await imageId(FAKES_IMAGE)) ? null : "fakes image missing after build";
      },
    ],
    [
      "an internal network has no route out",
      async () => {
        const name = `verify-doctor-${randomUUID().slice(0, 8)}`;
        await docker(["network", "rm", name]);
        const created = await docker(["network", "create", "--internal", name]);
        if (created.code !== 0) return "cannot create an internal network";
        const probe = await docker([
          "run",
          "--rm",
          "--network",
          name,
          "--entrypoint",
          "node",
          FAKES_IMAGE,
          "-e",
          "fetch('https://api.anthropic.com').then(()=>process.exit(0),()=>process.exit(3))",
        ]);
        await docker(["network", "rm", name]);
        return probe.code === 3 ? null : "a container on the internal network reached the internet";
      },
    ],
    [
      "fixtures are complete and synthetic",
      async () => {
        const problems = fixtureProblems(
          FIXTURE_DIR,
          [...new Set([...SCENARIOS, ...RELEASE_SCENARIOS])]
            .filter((s) => !("runStandalone" in s))
            .map((s) => s.name),
        );
        return problems.length ? problems.join("; ") : null;
      },
    ],
  ];
  let failed = 0;
  for (const [name, check] of checks) {
    const problem = await check().catch((err: unknown) =>
      err instanceof Error ? err.message : String(err),
    );
    console.log((problem ? "FAIL " : "ok   ") + name + (problem ? `: ${problem}` : ""));
    if (problem) failed += 1;
  }
  return failed ? 1 : 0;
}

function coverageCommand(): number {
  const report = coverage(SCENARIOS);
  console.log(
    `${report.covered} of ${report.capabilities} capabilities proven by a scenario, ${report.gaps.length} declared gaps in verify/gaps.ts`,
  );
  for (const problem of report.problems) console.log(`FAIL ${problem}`);
  return report.problems.length ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      image: { type: "string", default: "tangerine:verify" },
      repeat: { type: "string", default: "1" },
      "max-spend": { type: "string", default: "0" },
    },
  });
  switch (command) {
    case "doctor":
      return doctor(values.image);
    case "coverage":
      return coverageCommand();
    case "prepare-upgrade": {
      const image = await prepareUpgradeImage(REPO);
      console.log(
        image
          ? `built ${image}`
          : "no upgrade baseline is pinned in verify/lib/upgrade.ts; lifecycle-upgrade and lifecycle-rollback are declared gaps",
      );
      return 0;
    }
    case "list":
      for (const s of SCENARIOS)
        console.log(`${s.name}\n  ${s.summary}\n  proves: ${s.proves.join(", ")}`);
      return 0;
    case "run":
      if (!/^[1-9][0-9]*$/.test(values.repeat))
        throw new Error("--repeat needs a whole number of rounds");
      return run(positionals, { image: values.image, repeat: Number(values.repeat) });
    case "record":
      return record(positionals[0], { image: values.image, maxSpend: Number(values["max-spend"]) });
    default:
      console.log(USAGE);
      return command === undefined || command === "help" || command === "--help" ? 0 : 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  },
);
