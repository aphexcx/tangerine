---
name: verify-tangerine
description: Prove a Tangerine change end to end against the built Docker image, hermetically, with the pnpm verify CLI. Use before opening or reviewing a pull request, when a change touches calls, workflows, emergencies, text channels, the API, MCP, migrations or the image, and when a capability has no scenario yet.
---

# verify-tangerine

`pnpm verify` runs the image a deployment would run on a Docker network with no route out. It drives the image only through real entry points: the Retell socket and webhook protocol, the HTTP API, MCP and the image CLI. Vendors are fakes that journal every request, and model replies replay from recorded fixtures. Any request that no scenario expects fails the run.

## Launch

```sh
pnpm install --frozen-lockfile
docker build --platform linux/amd64 --build-arg GIT_COMMIT=$(git rev-parse HEAD) -t tangerine:verify .
pnpm verify prepare-upgrade
pnpm verify doctor
pnpm verify run
```

Each scenario gets a fresh cell. The runner migrates and bootstraps a new volume, starts the server, and creates a synthetic world through `/v1`. The world uses +1555 numbers only. The clock is fixed at 2026-03-04 15:00:00 UTC through libfaketime from the fakes image. Exit code 0 is green.

## Doctor

`pnpm verify doctor` must print only `ok` lines. It checks for:

- docker
- Node 24
- the image exists and runs as a non-root user
- the fakes image builds
- the internal network has no internet route
- fixtures that hold only +1555 numbers and nothing shaped like a key or socket URL

Run it first when a failure is not explained by the scenario.

## Drive

- `pnpm verify list`: shows the scenarios and the capability ids each one proves.
- `pnpm verify prepare-upgrade`: builds the pinned release commit from local Git history. Run this before full replay, `lifecycle-upgrade`, or `lifecycle-rollback`. When `UPGRADE_BASELINE` in `verify/lib/upgrade.ts` is `null`, as it is until a release after 0.1.0 can upgrade from 0.1.0, it builds nothing and exits 0, both lifecycle scenarios are left out of the registry, and `verify/gaps.ts` declares their capabilities as gaps. To pin a release, set `UPGRADE_BASELINE` to its full commit SHA. Replay uses local Core images and isolated scenario containers; building the fakes image can fetch dependencies. Both lifecycle scenarios test compatibility with the pinned source rebuild, not the published artifact.
- `pnpm verify run [scenario ...] [--image <ref>] [--repeat <n>]`: runs scenarios. `--repeat 20` is the determinism proof. It fails unless every round gives the same digest.
- `pnpm verify record <scenario> --max-spend <usd>`: records model replies. It needs `ANTHROPIC_API_KEY` and refuses to run in CI. It sends only requests it has not seen to Anthropic, and repeats passes until a pass forwards nothing. Commit the fixture diff.
- A scenario is a module in `verify/scenarios/`, registered in `verify/scenarios/index.ts`. Assert behavior on rows and tool effects with `node:assert/strict`, not on wording. Pass the values that must repeat to `ctx.observe`. Expected values never come from the code under test: what a caller must hear on a safety path and what must be stored are literals in the scenario, so a regression in the source cannot move the expectation with it.
- A configured-line scenario names `openingOrder: "router-first"` or `"stream-first"`. The fake pairs each call's router and hold requests by caller text and withholds the losing reply until the cell logs the winning decision. Fixtures contain request/reply entries only, with no ordering annotations. A missing reply fails with `missing-opening-fixture` and the scenario and call names. Coverage requires both orders to be exercised. Recording primes missing replies, then requires a no-forward pass with the named order confirmed.
- A call can cut the agent off: `call(lines, { cutOffs: [1] })` keeps only the first half of the agent turn before caller line 1, with no closing punctuation, as Retell's transcript does when the caller interrupts. `holdCuts: [1]` keeps only the agent turn's first sentence, its hold phrase. `lateCallers: [2]` cuts the agent turn the same way and lists caller line 2 before it, with word times showing the caller started later, as Retell does when the caller talks over the agent.
- A scenario can set extra cell environment with `env`. `holdFirstModelResponseMs` delays the run's first request only for answer-hedging tests, not opening ordering. When the client gives up on a held response, the journal records it as `abandoned`. `cell.query(sql, ...params)` reads the cell database read-only, for example `call_model_requests`.
- A changed prompt, tool schema or caller line changes the model requests. The run then fails at the first request that differs from the fixture. Re-record that scenario in the same pull request.

## Evidence

`verify-results/<run>/report.json` holds the commit, the image id, and each scenario's result, duration and digest. Each scenario directory holds:

- `observations.json`: the values that are hashed
- `fakes.json`: the vendor journal
- one transcript per call
- `core.log`
- `error.txt`, when the scenario failed

CI builds one image and splits the registered scenarios across four parallel jobs. Each shard runs its scenarios twice and uploads evidence as `verify-results-1`, `verify-results-2`, `verify-results-3`, or `verify-results-4`. To read a failure, open the evidence artifact for that shard.

The `Verify end to end` check is the aggregate job. It requires the image build and all four shard jobs to succeed, runs coverage, and checks all four passing reports against the expected commit, image ID, report checksums, scenario lists, and matching round digests. A failed, cancelled, or skipped shard, or a missing or invalid report, prevents the check from passing.

## Cleanup

The runner removes the containers and the network it created: `verify-core-<scenario>`, `verify-fakes-<pid>` and `verify-<pid>`. After an interrupted run, remove those names with `docker rm -f` and `docker network rm`. Never remove containers by image. `verify-results/` is git-ignored.

## Feature map

`verify/features.ts` lists capabilities that the code does not define on its own. `pnpm verify coverage` collects every capability: the built-in workflows, custom workflow outcomes, emergency kinds, every registry operation over the API, MCP and CLI, and the feature map entries. It then requires each one to be proven by a scenario or listed in `verify/gaps.ts`. Delete a gap in the pull request that proves it.
