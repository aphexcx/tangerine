import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LINE_TEMPLATES } from "../../src/lines/config.js";
import { RENTVINE_HOST } from "../fakes/rentvine.js";
import type { JournalEntry } from "../fakes/server.js";
import { placeCall } from "../retell/caller.js";
import { Cell, FAKES_CA, type Harness, SECRETS } from "./cell.js";
import { canonical, digest } from "./digest.js";
import { containerIp, docker, dockerOk } from "./docker.js";
import { createFakesTls, needsFakesTls, WEBHOOK_HOST } from "./fakes-tls.js";
import { MANAGED_PORT, managedListenerHost, managedWriteSecret } from "./managed.js";
import { watchOpeningDecisions } from "./opening.js";
import { prepareFaketimeAssets } from "./permissions.js";
import type { CallDetail, LineSetup, Scenario, ScenarioContext } from "./scenario.js";
import { UPGRADE_BASELINE, UPGRADE_IMAGE } from "./upgrade.js";
import { AGENT_ID, LINE_NUMBER, seedWorld, TRANSFER_NUMBER, UNKNOWN_CALLER } from "./world.js";

export const REPO = resolve(import.meta.dirname, "../..");
export const FIXTURE_DIR = join(REPO, "verify/fixtures");
export const FAKES_IMAGE = "tangerine-verify-fakes:local";

type FakesState = {
  heldModelReplyProblems: string[];
  inflight: number;
  spentUsd: number;
  journal: JournalEntry[];
  unusedFixtures: string[];
  openingProblems: string[];
};

export type ScenarioResult = {
  name: string;
  ok: boolean;
  durationMs: number;
  digest: string | null;
  error: string | null;
  spentUsd?: number;
  recorded?: number;
};

export type RunOptions = {
  image: string;
  mode: "replay" | "record";
  maxSpendUsd: number;
  resultsDir: string;
  fakesTls?: boolean;
  rentvine?: boolean;
  webhookNetwork?: boolean;
  managedNetwork?: boolean;
};

export async function buildFakesImage(): Promise<void> {
  await dockerOk(["build", "-q", "-t", FAKES_IMAGE, join(REPO, "verify/fakes")]);
}

export async function openHarness(
  options: RunOptions,
): Promise<Harness & { close(): Promise<void> }> {
  if (options.rentvine && options.mode === "record")
    throw new Error("Rentvine scenarios only support sealed replay");
  const runId = randomUUID().slice(0, 8);
  const controlToken = randomUUID();
  const label = `verify-run=${runId}`;
  const network = `verify-${runId}`;
  const webhookNetwork = options.webhookNetwork ? `verify-${runId}-webhooks` : undefined;
  const managedNetwork = options.managedNetwork ? `verify-${runId}-managed` : undefined;
  let managedHost: string | undefined;
  const fakesName = `verify-fakes-${runId}`;
  let fakesTlsDir: string | undefined;
  const removeRun = () => {
    const ids = execFileSync("docker", ["ps", "-aq", "--filter", `label=${label}`])
      .toString()
      .split("\n")
      .filter(Boolean);
    if (ids.length) execFileSync("docker", ["rm", "-fv", ...ids], { stdio: "ignore" });
    for (const name of [network, webhookNetwork, managedNetwork].filter(
      (name) => name !== undefined,
    ))
      spawnSync("docker", ["network", "rm", name], { stdio: "ignore" });
    if (fakesTlsDir) rmSync(fakesTlsDir, { recursive: true, force: true });
  };
  const onSignal = (signal: NodeJS.Signals) => {
    try {
      removeRun();
    } finally {
      process.exit(signal === "SIGINT" ? 130 : 143);
    }
  };
  mkdirSync(options.resultsDir, { recursive: true });
  await buildFakesImage();
  const faketimeDir = join(options.resultsDir, "faketime");
  mkdirSync(faketimeDir, { recursive: true });
  let closed = false;
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const close = async () => {
    if (closed) return;
    closed = true;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    removeRun();
  };
  try {
    const holder = (await dockerOk(["create", "--label", label, FAKES_IMAGE])).trim();
    await dockerOk([
      "cp",
      `${holder}:/usr/lib/faketime/libfaketime.so.1`,
      join(faketimeDir, "libfaketime.so.1"),
    ]);
    prepareFaketimeAssets(faketimeDir);
    await dockerOk(["rm", "-f", holder]);
    await dockerOk(["network", "create", "--internal", "--label", label, network]);
    const first = Number.parseInt(runId.slice(0, 2), 16);
    if (webhookNetwork)
      await createInternalNetwork(
        webhookNetwork,
        label,
        [],
        (n) => `11.89.${(first + n) % 256}.0/24`,
      );
    if (managedNetwork) {
      const subnet = await createInternalNetwork(
        managedNetwork,
        label,
        ["--ipv6"],
        (n) => `fd5c:7a1e:${((first + n) % 256).toString(16)}::/64`,
      );
      managedHost = subnet.replace("::/64", "::10");
    }
    mkdirSync(FIXTURE_DIR, { recursive: true });
    const uid = execFileSync("id", ["-u"]).toString().trim();
    const gid = execFileSync("id", ["-g"]).toString().trim();
    if (options.fakesTls || options.rentvine) fakesTlsDir = createFakesTls(options.rentvine);
    process.env.VERIFY_CONTROL_TOKEN = controlToken;
    await dockerOk([
      "run",
      "-d",
      "--label",
      label,
      "--name",
      fakesName,
      "--network",
      network,
      "--network-alias",
      "fakes",
      ...(options.rentvine
        ? [
            "--network-alias",
            RENTVINE_HOST,
            "--sysctl",
            "net.ipv4.ip_unprivileged_port_start=443",
            "-e",
            "VERIFY_FAKES_RENTVINE=1",
          ]
        : []),
      "--user",
      `${uid}:${gid}`,
      "-v",
      `${FIXTURE_DIR}:/fixtures${options.mode === "record" ? "" : ":ro"}`,
      "-e",
      "VERIFY_FIXTURE_DIR=/fixtures",
      "-e",
      `VERIFY_RETELL_API_KEY=${SECRETS.retellKey}`,
      "-e",
      "VERIFY_CONTROL_TOKEN",
      ...(fakesTlsDir ? ["-v", `${fakesTlsDir}:/fakes-tls:ro`, "-e", "VERIFY_FAKES_TLS=1"] : []),
      ...(options.mode === "record" ? ["-e", "VERIFY_RECORD_KEY"] : []),
      FAKES_IMAGE,
    ]);
    if (options.mode === "record") await dockerOk(["network", "connect", "bridge", fakesName]);
    if (webhookNetwork)
      await dockerOk(["network", "connect", "--alias", WEBHOOK_HOST, webhookNetwork, fakesName]);
    const fakesUrl = `http://${await containerIp(fakesName, network)}:4010`;
    for (let i = 0; i < 100; i++) {
      try {
        await fetch(`${fakesUrl}/__verify/state`, { headers: { "x-verify-token": controlToken } });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    return {
      runId,
      controlToken,
      image: options.image,
      fakesImage: FAKES_IMAGE,
      network,
      fakesName,
      fakesUrl,
      faketimeDir,
      runDir: options.resultsDir,
      ...(fakesTlsDir && { fakesTlsDir }),
      ...(webhookNetwork && { webhookNetwork }),
      ...(managedNetwork &&
        managedHost && { managedNetwork: { name: managedNetwork, host: managedHost } }),
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}

async function createInternalNetwork(
  name: string,
  label: string,
  flags: string[],
  subnet: (offset: number) => string,
): Promise<string> {
  for (let offset = 0; ; offset++) {
    const created = await docker([
      "network",
      "create",
      "--internal",
      "--label",
      label,
      ...flags,
      "--subnet",
      subnet(offset),
      name,
    ]);
    if (created.code === 0) return subnet(offset);
    if (offset === 255 || !/overlap/i.test(created.stderr))
      throw new Error(`docker network create failed: ${created.stderr.trim().slice(0, 600)}`);
  }
}

function lineBinding(setup: LineSetup, propertyId: string): Record<string, unknown> {
  if (setup.kind === "legacy") return {};
  const template = LINE_TEMPLATES.find((t) => t.id === setup.template);
  if (!template) throw new Error(`unknown template ${setup.template}`);
  return {
    line: {
      schemaVersion: 1,
      lineId: "line-verify",
      propertyId,
      revision: 1,
      name: template.name,
      template: { id: template.id, version: template.version },
      workflows: [...template.workflows, ...(setup.customWorkflows ?? [])],
      ...(setup.routing && { routing: setup.routing }),
    },
  };
}

async function fakesState(harness: Harness, signal?: AbortSignal): Promise<FakesState> {
  return (await (
    await fetch(`${harness.fakesUrl}/__verify/state`, {
      headers: { "x-verify-token": harness.controlToken },
      ...(signal && { signal }),
    })
  ).json()) as FakesState;
}

async function waitForCallSettled(cell: Cell, providerCallId: string): Promise<CallDetail> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const page = await cell.api<{ items: CallDetail["call"][] }>("GET", "/calls?limit=50");
    const found = page.items.find((c) => c.providerCallId === providerCallId);
    if (
      found &&
      found.status !== "in_progress" &&
      !["pending", "running"].includes(found.triageStatus) &&
      cell.query("select 1 from lead_events where call_id = ? and summary_pending = 1", found.id)
        .length === 0
    )
      return cell.api<CallDetail>("GET", `/calls/${found.id}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`call ${providerCallId} was not finalized, triaged and summarized within 60 s`);
}

export async function runScenario(
  harness: Harness,
  scenario: Scenario,
  options: RunOptions,
): Promise<ScenarioResult> {
  const started = Date.now();
  const evidenceDir = join(options.resultsDir, scenario.name);
  rmSync(evidenceDir, { recursive: true, force: true });
  mkdirSync(evidenceDir, { recursive: true });
  const observations: Record<string, unknown> = {};
  const baselineImage =
    scenario.useUpgradeBaseline && UPGRADE_IMAGE
      ? (await docker(["image", "inspect", "--format", "{{.Id}}", UPGRADE_IMAGE])).stdout.trim()
      : undefined;
  const cell = new Cell(
    harness,
    scenario.name,
    evidenceDir,
    baselineImage,
    scenario.receivesWebhooks === true,
    scenario.evidenceSecrets,
  );
  let running = false;
  let recorded = 0;
  let spentUsd = 0;
  let openingWatcher: ReturnType<typeof watchOpeningDecisions> | undefined;
  const passed = (): ScenarioResult => {
    const text = canonical(observations);
    writeFileSync(join(evidenceDir, "observations.json"), `${text}\n`);
    return {
      name: scenario.name,
      ok: true,
      durationMs: Date.now() - started,
      digest: digest(text),
      error: null,
      ...(options.mode === "record" ? { spentUsd, recorded } : {}),
    };
  };
  try {
    if ("runStandalone" in scenario) {
      if (options.mode !== "replay") throw new Error("standalone scenarios only support replay");
      Object.assign(observations, await scenario.runStandalone({ harness, evidenceDir }));
      return passed();
    }
    if (scenario.useUpgradeBaseline && !baselineImage)
      throw new Error(
        UPGRADE_BASELINE
          ? "upgrade baseline image is missing; run pnpm verify prepare-upgrade"
          : "no upgrade baseline is pinned in verify/lib/upgrade.ts",
      );
    const loaded = await fetch(`${harness.fakesUrl}/__verify/scenario`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-verify-token": harness.controlToken },
      body: JSON.stringify({
        scenario: scenario.name,
        mode: options.mode,
        maxSpendUsd: options.maxSpendUsd,
        holdFirstModelResponseMs: scenario.holdFirstModelResponseMs ?? 0,
        routingCheckNumber: scenario.routingCheckNumber,
        rentvine: scenario.rentvine,
      }),
    });
    if (!loaded.ok) throw new Error("fakes refused the scenario");
    await cell.provision();
    const binding = {
      agentId: AGENT_ID,
      phoneNumber: LINE_NUMBER,
      propertyId: cell.propertyId,
      ...(scenario.transfer ? { emergencyTransferNumber: TRANSFER_NUMBER } : {}),
      ...lineBinding(scenario.line, cell.propertyId),
    };
    running = true;
    const env = {
      ...scenario.env,
      ...((scenario.routingCheckNumber || scenario.controlPlane) && {
        CONTROL_PLANE_BRIDGE_URL: "https://fakes:4443/api/cell/lines",
        CONTROL_PLANE_BRIDGE_CREDENTIAL: `c8c92c61-c05f-4a9a-a365-a9d25a606c91.${createHash("sha256").update(harness.controlToken).digest("base64url")}`,
      }),
      ...(scenario.sendsMail && { SMTP_FROM: "notifications@maplecourt.example" }),
      ...(scenario.managedListener && {
        MANAGED_PRIVATE_HOST: managedListenerHost(harness),
        MANAGED_PRIVATE_PORT: String(MANAGED_PORT),
        MANAGED_WRITE_ASSERTION_SECRET: managedWriteSecret(harness.controlToken),
      }),
      ...(needsFakesTls(scenario) && { NODE_EXTRA_CA_CERTS: FAKES_CA }),
      RETELL_BINDINGS: JSON.stringify([binding]),
    };
    await cell.start(env);
    openingWatcher = watchOpeningDecisions(cell, harness);
    const world = await seedWorld(cell, scenario.world ?? []);
    let calls = 0;
    const stopReleaseStage = async (stage: "baseline" | "candidate") => {
      const stageDir = join(evidenceDir, stage);
      mkdirSync(stageDir);
      const { errorLines, exitCode } = await cell.stop(stageDir);
      if (exitCode !== 0 || errorLines.length)
        throw new Error(`${stage} did not stop cleanly (exit ${exitCode}); see ${stage}/core.log`);
    };
    const ctx: ScenarioContext = {
      cell,
      world,
      ...(baselineImage && {
        async startUpgradeCandidate() {
          await stopReleaseStage("baseline");
          const candidateImage = (
            await dockerOk(["image", "inspect", "--format", "{{.Id}}", harness.image])
          ).trim();
          if (candidateImage === baselineImage) throw new Error("candidate is the baseline image");
          const candidateCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO })
            .toString()
            .trim();
          writeFileSync(
            join(evidenceDir, "upgrade-images.json"),
            JSON.stringify(
              {
                baseline: {
                  provenance: "source rebuild",
                  imageId: baselineImage,
                  commit: UPGRADE_BASELINE,
                },
                candidate: { imageId: candidateImage, commit: candidateCommit },
              },
              null,
              2,
            ),
          );
          await cell.start(env, candidateImage);
          const response = await fetch(`${cell.url}/version`);
          if (!response.ok) throw new Error(`candidate /version answered ${response.status}`);
          const version = (await response.json()) as { commit: string };
          if (version.commit !== candidateCommit)
            throw new Error("candidate /version does not match the checkout commit");
        },
        async startRollbackBaseline() {
          await stopReleaseStage("candidate");
          await cell.start(env, baselineImage);
        },
      }),
      observe(name, value) {
        if (name in observations) throw new Error(`observation ${name} recorded twice`);
        observations[name] = value;
      },
      async call(lines, callOptions = {}) {
        calls += 1;
        const callId = `call_verify_${scenario.name.replaceAll("-", "_")}_${calls}`;
        if (scenario.line.kind === "template" && scenario.env?.RETELL_OPENING_ROUTER !== "false") {
          if (!scenario.openingOrder)
            throw new Error(`missing-opening-order: ${scenario.name} ${callId}`);
          const response = await fetch(`${harness.fakesUrl}/__verify/opening`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-verify-token": harness.controlToken },
            body: JSON.stringify({ callId, callerText: lines[0], order: scenario.openingOrder }),
          });
          if (!response.ok) {
            const error = (await response.json()) as { error: string };
            throw new Error(error.error);
          }
        }
        const result = await placeCall(
          {
            coreUrl: cell.url,
            fakesUrl: harness.fakesUrl,
            controlToken: harness.controlToken,
            socketSecret: SECRETS.socketSecret,
            webhookKey: SECRETS.retellKey,
            now: () => cell.now(),
          },
          {
            callId,
            agentId: AGENT_ID,
            from: callOptions.from ?? UNKNOWN_CALLER,
            to: LINE_NUMBER,
            lines,
            terminalWebhooks: callOptions.terminalWebhooks ?? "delivered",
            ...(callOptions.heldModelReply && { heldModelReply: callOptions.heldModelReply }),
            ...(callOptions.cutOffs && { cutOffs: callOptions.cutOffs }),
            ...(callOptions.holdCuts && { holdCuts: callOptions.holdCuts }),
            ...(callOptions.lateCallers && { lateCallers: callOptions.lateCallers }),
          },
        );
        writeFileSync(
          join(evidenceDir, `${callId}.transcript.json`),
          JSON.stringify(result, null, 2),
        );
        const call = await waitForCallSettled(cell, callId);
        return { result, call };
      },
    };
    let scenarioError: unknown = null;
    await scenario.run(ctx).catch((err: unknown) => {
      scenarioError = err;
    });
    await openingWatcher.close();
    running = false;
    const { errorLines } = await cell.stop(evidenceDir);
    const state = await fakesState(harness, scenario.checkJournal && AbortSignal.timeout(5_000));
    writeFileSync(
      join(evidenceDir, "fakes.json"),
      cell.filterEvidence(JSON.stringify(state, null, 2)),
    );
    if (cell.evidenceLeak) throw new Error("credential material found in scenario evidence");
    if (options.mode === "record") {
      const flushed = await fetch(`${harness.fakesUrl}/__verify/flush`, {
        method: "POST",
        headers: { "x-verify-token": harness.controlToken },
      });
      if (!flushed.ok) throw new Error("fixture flush failed");
      recorded = ((await flushed.json()) as { recorded: number }).recorded;
      spentUsd = state.spentUsd;
    }
    if (scenarioError) throw scenarioError;
    scenario.checkJournal?.(state.journal, cell);
    if (scenario.routingCheckNumber) {
      const checks = state.journal.filter(({ service }) => service === "routing");
      if (checks.length !== 1 || checks[0]?.outcome !== "served")
        throw new Error("expected one successful routing destination check");
      const detail = checks[0].detail as { number: string; orgId: string };
      if (detail.orgId !== cell.orgId || detail.number !== scenario.routingCheckNumber)
        throw new Error("routing destination check used the wrong organization or number");
    }
    if (scenario.expectedTelnyxSends !== undefined) {
      const sends = state.journal.filter(
        ({ service, method, path }) =>
          service === "telnyx" && method === "POST" && path === "/v2/messages",
      );
      if (sends.length !== scenario.expectedTelnyxSends)
        throw new Error(
          `expected ${scenario.expectedTelnyxSends} Telnyx sends at shutdown, saw ${sends.length}`,
        );
    }
    if (openingWatcher.problems.length) throw new Error(openingWatcher.problems.join("; "));
    if (state.openingProblems.length) throw new Error(state.openingProblems.join("; "));
    if (state.heldModelReplyProblems.length)
      throw new Error(state.heldModelReplyProblems.join("; "));
    const unexpected = state.journal.filter((entry) => entry.outcome === "unexpected");
    if (unexpected.length)
      throw new Error(`unexpected vendor requests: ${JSON.stringify(unexpected).slice(0, 2000)}`);
    if (options.mode === "replay" && state.unusedFixtures.length)
      throw new Error(`fixtures recorded but not requested: ${state.unusedFixtures.join(", ")}`);
    observations.vendorRequests = state.journal
      .map(({ service, method, path, outcome, key }) =>
        [service, method, path, key ?? "", outcome === "recorded" ? "served" : outcome].join(" "),
      )
      .sort();
    if (errorLines.length)
      throw new Error(`error-level log lines: ${errorLines.slice(0, 3).join("\n").slice(0, 1500)}`);
    const db = new DatabaseSync(join(cell.dataDir, "tangerine.db"), { readOnly: true });
    try {
      observations.ledger = db.prepare("select count(*) as n from __drizzle_migrations").get();
    } finally {
      db.close();
    }
    return passed();
  } catch (err) {
    await openingWatcher?.close();
    if (running) await cell.stop(evidenceDir).catch(() => undefined);
    await docker(["rm", "-f", cell.container]);
    const safeError = cell.filterEvidence(err instanceof Error ? err.message : String(err));
    const error = cell.evidenceLeak ? "credential material found in scenario evidence" : safeError;
    writeFileSync(join(evidenceDir, "error.txt"), `${error}\n`);
    return {
      name: scenario.name,
      ok: false,
      durationMs: Date.now() - started,
      digest: null,
      error,
      ...(options.mode === "record" ? { spentUsd, recorded } : {}),
    };
  }
}
