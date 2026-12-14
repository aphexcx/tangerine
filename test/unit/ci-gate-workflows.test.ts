import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

const STEP_NAME = "Require a successful CI push run for the commit";
const WORKFLOWS = ["publish-image.yml", "release.yml"];
const COMMIT = "a".repeat(40);
const OTHER_COMMIT = "b".repeat(40);

type Workflow = { jobs: Record<string, { steps?: { name?: string; run?: string }[] }> };
type Run = { head_sha: string; event: string; status: string; conclusion: string | null };

const workflowText = (file: string): string =>
  readFileSync(new URL(`../../.github/workflows/${file}`, import.meta.url), "utf8");

function gateScript(file: string): string {
  const workflow = parse(workflowText(file)) as Workflow;
  const steps = Object.values(workflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .filter((step) => step.name === STEP_NAME);
  expect(steps).toHaveLength(1);
  const script = steps[0]?.run;
  if (script === undefined) throw new Error(`${file}: step "${STEP_NAME}" has no run`);
  return script;
}

const run = (status: string, conclusion: string | null, overrides: Partial<Run> = {}): Run => ({
  head_sha: COMMIT,
  event: "push",
  status,
  conclusion,
  ...overrides,
});

const hasJq = spawnSync("jq", ["--version"]).status === 0;

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ci-gate-"));
  const gh = join(dir, "gh");
  writeFileSync(
    gh,
    [
      "#!/bin/bash",
      '[ "$1" = api ] && [ "$3" = --jq ] || exit 2',
      'printf "%s\\n" "$2" > "$GH_URL_FILE"',
      'jq -r "$4" < "$GH_RUNS_FILE"',
      "",
    ].join("\n"),
  );
  chmodSync(gh, 0o755);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function gate(file: string, runs: Run[]) {
  const runsFile = join(dir, "runs.json");
  const urlFile = join(dir, "url.txt");
  writeFileSync(runsFile, JSON.stringify({ total_count: runs.length, workflow_runs: runs }));
  const result = spawnSync("bash", ["-e", "-c", gateScript(file)], {
    encoding: "utf8",
    env: {
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      COMMIT,
      GITHUB_REPOSITORY: "owner/repo",
      GH_URL_FILE: urlFile,
      GH_RUNS_FILE: runsFile,
    },
  });
  return { status: result.status, output: result.stdout + result.stderr, url: readUrl(urlFile) };
}

function readUrl(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

describe.each(WORKFLOWS)("%s requires a successful CI push run", (file) => {
  it("asks for the commit's push runs with no status filter", () => {
    expect(workflowText(file)).not.toMatch(/status=(success|completed)/);
    expect(gateScript(file)).not.toMatch(/[?&]status=/);
    expect(gateScript(file)).toContain('runs?head_sha=$COMMIT&event=push&per_page=20" --jq');
  });

  describe.skipIf(!hasJq && !process.env.CI)("decides on each run's own result", () => {
    it("asks GitHub for the commit's push runs of ci.yml, 20 at most, with no status filter", () => {
      const { url } = gate(file, [run("completed", "success")]);
      expect(url).toBe(
        `repos/owner/repo/actions/workflows/ci.yml/runs?head_sha=${COMMIT}&event=push&per_page=20`,
      );
    });

    it.each([
      ["one completed successful push run", [run("completed", "success")]],
      [
        "a failed run and a successful run",
        [run("completed", "failure"), run("completed", "success")],
      ],
      [
        "a successful run among queued and cancelled ones",
        [run("queued", null), run("completed", "cancelled"), run("completed", "success")],
      ],
    ])("passes for %s", (_name, runs) => {
      const { status } = gate(file, runs);
      expect(status).toBe(0);
    });

    it.each([
      ["a completed failed run only", [run("completed", "failure")], "completed/failure"],
      ["an in-progress run only", [run("in_progress", null)], "in_progress/null"],
      ["a queued run only", [run("queued", null)], "queued/null"],
      [
        "a run that is not completed even though it carries a success conclusion",
        [run("in_progress", "success")],
        "in_progress/success",
      ],
      ["a cancelled run only", [run("completed", "cancelled")], "completed/cancelled"],
      ["a skipped run only", [run("completed", "skipped")], "completed/skipped"],
      ["a timed-out run only", [run("completed", "timed_out")], "completed/timed_out"],
      [
        "a successful pull_request run only",
        [run("completed", "success", { event: "pull_request" })],
        "none",
      ],
      [
        "a successful run for another commit only",
        [run("completed", "success", { head_sha: OTHER_COMMIT })],
        "none",
      ],
      ["no runs", [], "none"],
    ])("refuses %s", (_name, runs, found) => {
      const { status, output } = gate(file, runs);
      expect(status).toBe(1);
      expect(output).toContain(`no successful CI push run for ${COMMIT}`);
      expect(output).toContain(`(status/conclusion): ${found}`);
    });
  });
});
