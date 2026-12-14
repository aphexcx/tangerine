# Tangerine voice agent simulation harness

`pnpm sim` runs simulated phone calls against the real voice agent, so caller experience can be tested at volume without placing a call. Each conversation:

1. Seeds a fresh organization and the Maple Court world in a SQLite file (`sim/world.ts`): seven units and residents, one open work order, and the policy, emergency and FAQ documents. Caller recognition is off unless the scenario's `world` turns it on; the `recognition` scenarios do, and one adds a household member who shares a resident's line. Legacy calls use the Retell greeting. Configured calls use the anonymous configured-line greeting, even when caller ID matches a resident.
2. Lets a cheap caller model (`claude-haiku-5-5` by default) play a persona from `sim/corpus.ts`. The persona has a goal and hidden facts: name, unit, problem, severity, access, pets and callback number. It reveals them only when asked, so the conversation follows the agent's questions.
3. Passes every caller utterance through a seeded speech-recognition noise layer (`sim/noise.ts`) before the agent sees it. The layer adds misspellings, homophones, phrase garbles such as "slow drip" to "slide direct", dropped and merged words, number variants ("four b", "for bee", "4 B"), fillers, self-corrections, cut-offs and run-ons. The same seed, scenario, variant and turn always distort the same caller text the same way. The caller model is not deterministic, so whole runs are not reproducible.
4. Drives the real `ClaudeVoiceAgent` and tools. Legacy scenarios use the existing simulated reconstruction and persistence loop, rather than `RetellSession` itself. They support seeded barge-ins, and `--lifecycle persistent` keeps one agent for the whole call. Configured-line scenarios require `--lifecycle retell` and send Retell frames through a real `RetellSession`, including its workflow transitions, transcript synchronization and response deadline. Their current driver does not simulate barge-ins, reconnects or concurrent frames. Neither driver places a phone call.
5. Finalizes the call and runs the real post-call triage (`processTriageForCall` with `ClaudeTriageRunner`).
6. Scores the call:
   - Deterministic checks on tool calls, the spoken transcript and database rows (`sim/score.ts`): verification, the greeting the scenario expects, identity leaks (a resident name the caller had not said, except the greeted first name until the caller says no, and a unit or open request on file spoken before `lookup_resident` confirmed the caller), required and forbidden tools, emergency tier, "nine one one" only for life safety, the confirmed callback number, work order count, priority, category and unit, triage category, urgency and responsibility, invented unit numbers, and digits or symbols in speech.
   - A Sonnet judge for speech quality (`sim/judge.ts`): short sentences, one question at a time, no parroting, no promised times, no invented facts, the policy answer, off-topic refusal, and how the agent handled unclear speech.

Variant 0 of each scenario uses clean speech. Odd variants use the `light` noise profile and even variants `heavy`.

## Running

```sh
pnpm sim --list
pnpm sim --max-spend 2 --scenario ambiguous_severity,life_safety --variants 3
pnpm sim --max-spend 25 --variants 5 --concurrency 6 --seed pilot1
```

Every run sends real, billed Anthropic requests, so `--max-spend` is required. With `TANGERINE_LLM_PROVIDER=openrouter` and `OPENROUTER_API_KEY` set, every role runs on OpenRouter instead: voice and triage go through the same provider as a cell on OpenRouter, and a model id without a slash becomes OpenRouter's id for the same model, so `claude-sonnet-5-5` runs as `anthropic/claude-sonnet-5.5`. Before each request the meter reserves its worst case, and a request whose estimated worst case could push spend past the cap is not sent. The estimate is a pessimistic heuristic, not a guarantee. A conversation the cap cuts short is reported as `budget_stopped` and left out of the pass rates. Model overrides are `--voice-model`, `--triage-model`, `--caller-model` and `--judge-model`. `--no-judge` skips the judge. `pnpm sim --help` lists every option.

Results go to `sim-results/<run id>/`, which is ignored by git:

- `results.jsonl` is appended as each conversation finishes.
- `usage.jsonl` is appended as each model request settles, including conservative estimates for incomplete requests, so partial runs retain their metered fees.
- `results.json` holds the complete run.
- `report.md` has the failure clusters with example transcripts, plus pass rates by scenario, group, noise profile, noise type and check, then latency, tokens and cost by role. Its provider line says which provider ran, and its turn type table gives, for each first tool an agent turn called (or `no tool`), the time to first text and to the end of the turn, thinking tokens, cached and uncached input tokens.

To compare Anthropic direct with OpenRouter on the emergency and leasing turns, run the same command once with each provider's settings and read the two turn type tables side by side:

```sh
TANGERINE_LLM_PROVIDER=openrouter pnpm sim --max-spend 5 --no-judge --variants 3 --seed compare --scenario property_emergency,life_safety,configured-blank-emergency,configured-prospective-inquiry,configured-smoke-repeat
TANGERINE_LLM_PROVIDER=anthropic pnpm sim --max-spend 5 --no-judge --variants 3 --seed compare --scenario property_emergency,life_safety,configured-blank-emergency,configured-prospective-inquiry,configured-smoke-repeat
```

`--answer-hedge` runs every voice answering request the way `RETELL_ANSWER_HEDGE=true` runs it on a cell: a request with no stream event 2.5 seconds after it started gets one identical second request, and whichever sends its first event first answers. It applies to both drivers, legacy and Retell session. The report then adds an "Answering second try" table for the voice model: answering requests, how many started a second request, how many the second answered, and the first-event time the caller waited (p50, p90, p99, max and count over 3 s) next to the first request's own time. A first request cut off before its own first event counts at the time the second answered, so that row is a lower bound. Each second request is billed and metered like any other. Without the flag nothing is hedged and the report is unchanged. To measure it on OpenRouter:

```sh
TANGERINE_LLM_PROVIDER=openrouter pnpm sim --max-spend 10 --no-judge --variants 3 --seed hedge --answer-hedge
```

The database defaults to `sim-results/tangerine-sim.db`, created and migrated on first use. Override it with `--database-path` or `SIM_DB_PATH`.

For configured scenarios, setting `SIM_CAPTURE_PATH` appends voice-model requests and related events as JSON lines to that file. Each record has a `conversationId` matching the simulated call ID, including when runs overlap. The capture includes prompts, messages, and tool results, so protect it like the transcripts and do not commit it.

## Tests

`pnpm test` never calls a model. `test/integration/sim-harness.test.ts` runs one full conversation in both lifecycles. It uses scripted model responses served through the real Anthropic SDK, the real agent, tools, triage, meter and report, and covers the spend cap refusing the first request. It also checks that each `recognition` scenario's world produces the greeting the scenario expects, and that a recognized persona's conversation opens with the first-name greeting. `test/unit/sim-noise.test.ts` and `test/unit/sim-score.test.ts` cover the noise layer, the scorer and the meter.

## Adding a scenario

Add an entry to `SCENARIOS` in `sim/corpus.ts` with a persona and expectations. The `resident()` helper reuses a seeded resident. `noise` takes scenario-specific garbles, a wrong unit for self-corrections, or a run-on clause, and `interruptRate` sets the barge-in rate. A reply shorter than the cut point is never interrupted. `world` turns on `callerRecognition` for the scenario's organization or adds residents, and `expect.recognized` says whether the greeting must ask for a first name.

Set `world.lineTemplate` to run a configured template through the Retell session. These scenarios use isolated SQLite rows and the same billed model settings and spend cap as other simulations. With `--lifecycle persistent`, the default corpus selects only legacy scenarios; explicitly selecting a configured scenario is an error. Successful workflow selection resets the agent before it emits a tool event, so persisted call turns are the authority for tool output. Privacy scenarios require `privacyTrigger` substrings to identify a delivered caller turn and a model request on that turn. An unobserved trigger is inconclusive and does not pass. The harness checks canaries against all voice-model request bodies, outbound socket frames, and persisted call turns of every role. Raw model requests are not written to the report. This is an exact-string check, not comprehensive protected-data verification. Existing transcripts and tool results in run artifacts can contain sensitive data and must be protected.

Configured simulations do not inject interruptions. Race coverage is provided separately by `test/unit/retell-workflow-emergency.test.ts` and `test/unit/retell-epoch.test.ts`.

Use `privacyAfter` for a transition where a canary is legitimately available earlier. It requires a delivered trigger and a model request on that turn, then scans subsequent model requests, socket frames, persisted call turns and office messages. If the persisted boundary cannot be established, the result is inconclusive and does not pass.

Scripted integration tests exercise workflow selection and public document retrieval offline; they do not validate real-model behavior. Configured interruptions, reconnects, concurrent frames, cross-transport execution, state-aware identity transitions, in-flight races and the document inventory remain outside this harness. Do not treat a passing subset as release approval.
