# Tangerine pack

**Tangerine, by madebywelch · `tangerine` 0.1.0 · Linux and macOS**

This pack runs Tangerine on the box itself and connects its MCP server to the box's agents over stdio. With the `tangerine` skill, an agent can read and change properties, residents, units, documents, calls, triage, work orders, webhook endpoints and the event log. There is no separate server, container or open port; whoever can start the MCP server can read the store, as with Tangerine's own stdio transport.

## Install

Run `gc tangerine install` once after the import, and again after the pack moves to a new commit. It downloads Node.js 24.22.3 from nodejs.org and checks it against `assets/node-v24.22.3.sha256`, builds Tangerine with pnpm from the same commit the pack came from, and applies the database migrations. Everything lives in the city under `.gc/runtime/packs/tangerine`: the build in `app/`, the SQLite store in `data/`, Node.js in `node/`. Together they take about 1 GB of disk.

## Settings

Tangerine starts with a clean environment and reads only its own settings file, `.gc/runtime/packs/tangerine/tangerine.env`, which the install creates empty with mode 0600. Reading and writing the store needs no settings. Triage calls a model, so it needs two names from Tangerine's `.env.example`:

- `TANGERINE_LLM_PROVIDER`: `anthropic`, `openai` or `openrouter`
- the matching key: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `OPENROUTER_API_KEY`

Put values only in that file, never in chat or a work log. Voice, SMS and phone numbers are not part of this pack.

## Check that it works

`gc tangerine check` prints the installed build and lists the tools the MCP server offers. `gc tangerine cli schema` prints the operation contract.

An empty store has no organization yet. From the city directory, `gc tangerine cli bootstrap --name <name> --output-file .gc/runtime/packs/tangerine/bootstrap.json` creates one and writes its HTTP API key to that file (mode 0600) rather than the screen. This pack does not use that key.
