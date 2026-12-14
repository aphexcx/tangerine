# Development

## Headless operation

Registered operations are reachable from the CLI in local or remote mode and from the HTTP API,
with shared schemas. CLI process exit codes and HTTP status codes use their respective transports:

```
tangerine schema                          # every operation, its flags and JSON Schema
tangerine property list --all --format jsonl
tangerine work-order list --status open
tangerine --mode remote --api-url https://api.example.com --api-key tg_live_... call list
```

The `tangerine` command is the `bin` entry in `package.json`. From a checkout, build it once and link it onto your PATH:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm link --global      # if pnpm reports no global bin directory, run `pnpm setup` once and open a new shell
tangerine schema
```

The link points at `dist/`, so run `pnpm build` again after you change the source. The command does not read `.env`; in local mode name the data directory with `--data-dir` or `TANGERINE_DATA_DIR`, or the database file with `TANGERINE_DB_PATH`. Without linking, `node dist/cli.js schema` runs the same command from a built checkout, and `pnpm cli schema` runs the TypeScript source and does read `.env`. Inside the Docker image the command is `node dist/cli.js`, for example `docker compose exec app node dist/cli.js schema`.

Local mode reads the data directory (`--data-dir` or `TANGERINE_DATA_DIR`). Destructive operations take
`--dry-run` and need `--yes`. See [docs/headless/OPERATIONS.md](headless/OPERATIONS.md) for the exit
codes and the runbook.
An agent should read [skills/tangerine/SKILL.md](../skills/tangerine/SKILL.md) before its first call;
[docs/headless/AGENTS.md](headless/AGENTS.md) is the short block that points it at a local (stdio)
or remote (HTTP) instance.

## Development

You need Node >=24.22.0 and <24.23.0 and pnpm (`corepack enable` installs the version pinned in `package.json`). Docker is optional, and only to build the image. No provider account or API key is needed to work on the code: the test suite uses fakes.

```sh
pnpm install --frozen-lockfile
cp .env.example .env    # only for running the app; tests do not read it
pnpm check              # biome check, tsc --noEmit, all tests
pnpm lint:fix
pnpm typecheck
pnpm test:unit          # no network, no database
pnpm test:integration   # no services; each worker owns a SQLite file in the OS temp directory
pnpm db:generate        # drizzle-kit: new migration from schema.ts
pnpm db:migrate
pnpm build              # dist/ via tsconfig.build.json
```

Integration tests migrate an empty file once into a template, then copy it to one file per worker (`tangerine-test-<run>-<worker>.db` in the OS temp directory), so files cannot see or truncate each other's rows. A run deletes its files when it ends, and leftovers from a killed run are pruned on the next start. Every table is emptied before each test. Unit tests use fake transports and models; integration tests exercise real local HTTP/WebSocket paths for both providers with fake upstreams. README webhook snippets, Retell setup values and seed payloads are checked against code. These tests do not place phone calls or prove live model behavior. CI runs the same lint, typecheck and tests on every pull request with no paid API keys, and builds the image.

- No test calls a real model, carrier or Retell. Network-facing code takes an injectable client.
- The documentation is part of the integrator contract. `test/unit/readme-snippets.test.ts` checks the webhook examples, verifier snippet, environment table and Retell example against the code, so update both together.
- Tool schemas sent to Anthropic must pass `test/unit/strict-tool-schemas.test.ts`.
- A database change is a new migration from `pnpm db:generate`. Never edit a migration that has been merged: existing databases have already applied it.
- Record breaking changes, such as renamed headers, metrics, environment variables or API fields, in the `Unreleased` section of [CHANGELOG.md](../CHANGELOG.md).

A nested `transaction` call runs as a savepoint on the same connection, so let every child settle before its parent continues, even after a sibling rejects, and never run statements on a parent handle while a child is open: otherwise SQLite can roll back the parent's statements or run a queued child after the rollback.

## Simulation

`pnpm sim` drives the real voice agent, tools and post-call triage against simulated callers, with speech-recognition noise and barge-in, then scores every conversation with deterministic checks and an LLM judge. It needs `ANTHROPIC_API_KEY`; the simulation keeps its own database file and sends real, billed Anthropic requests. The required `--max-spend` limit uses estimates and does not guarantee the provider bill.

```sh
pnpm sim --list
pnpm sim --max-spend 2 --scenario ambiguous_severity,life_safety --variants 3
```

With the default models, a conversation costs about $0.08 as metered by the harness, and a full pass of every scenario at four variants (124 conversations) about $10. Results land in `sim-results/<run id>/` (`report.md` has failure clusters and pass rates). Scenarios, scoring and options are in [sim/README.md](../sim/README.md). `pnpm test` never calls a model.

## Cutting a release

A release is a commit on `main` that CI has already tested and Publish image has already pushed as an image. The Release workflow gives that same image its version tags and creates the GitHub Release. It rebuilds nothing.

1. In `CHANGELOG.md`, rename `## Unreleased` to `## X.Y.Z - YYYY-MM-DD` and add a new empty `## Unreleased` above it. The text of that section becomes the release notes.
2. Set `version` in `package.json` to `X.Y.Z` if it is not already.
3. Merge to `main`, then wait for CI and Publish image to go green for the merge commit.
4. Push an annotated tag on that commit: `git tag -a vX.Y.Z -m vX.Y.Z <commit>` and `git push origin vX.Y.Z`.

The workflow then does these things in order, and stops at the first one that fails:

- Checks everything below before it pushes anything.
- Adds the image tags `X.Y.Z`, `X.Y` and `latest` to the image already published for the commit, so the released bytes are the tested ones. The job summary prints the digest.
- Creates the GitHub Release `vX.Y.Z` with the changelog section, the image tag and the digest.

`latest` moves only when X.Y.Z is the highest `vMAJOR.MINOR.PATCH` tag merged into `main`. `X.Y` moves only when X.Y.Z is the highest tag in its own X.Y series, so a fix for 0.1 after 0.2.0 updates `0.1` and leaves `latest` alone.

It refuses, with a one line reason, when:

- the tag is not exactly `vMAJOR.MINOR.PATCH` (digits only, no leading zeros, no suffix such as `-rc1`)
- the tag differs from `v` plus the `version` in `package.json` at that commit
- the commit is not on `main`, or has no successful CI push run
- `CHANGELOG.md` has no `## X.Y.Z - YYYY-MM-DD` section for the version, or the section is empty
- the commit has no published image yet (wait for Publish image and run the failed jobs again)
- the image tag `X.Y.Z` already points at a different image, because a version tag never moves
- a GitHub Release for the tag already exists, because a release is never overwritten

After a failure, fix the cause and re-run the failed jobs. This is safe: adding the same tags again changes nothing, and the release is created last. If the tag itself was wrong, delete it (and any release), fix, and tag again.

The workflow does not change package visibility, and it does not sign the image or publish build provenance. Both are worth adding later.
