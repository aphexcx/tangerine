import type { AnswerRequest, TranscriptEntry } from "./conversation.js";
import { ROLES } from "./meter.js";
import { NOISE_KINDS } from "./noise.js";
import { type ConversationResult, PROFILES, type RunResult } from "./run.js";
import type { CheckArea } from "./score.js";

const pct = (n: number, d: number) => (d === 0 ? "n/a" : `${Math.round((100 * n) / d)}%`);
const usd = (n: number) => `$${n.toFixed(n < 1 ? 3 : 2)}`;
const ms = (n: number | null | undefined) => (n == null ? "n/a" : `${(n / 1000).toFixed(2)} s`);

function quantile(values: number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? null;
}

function table(headers: string[], rows: (string | number)[][]): string {
  const esc = (v: string | number) => String(v).replaceAll("|", "\\|").replaceAll("\n", " ");
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${r.map(esc).join(" | ")} |`),
  ].join("\n");
}

export function answerHedgeCounts(requests: readonly AnswerRequest[]) {
  const groups: AnswerRequest[][] = [];
  const races = new Map<string, AnswerRequest[]>();
  for (const request of requests) {
    const race = request.raceId === null ? undefined : races.get(request.raceId);
    if (race) race.push(request);
    else {
      const group = [request];
      groups.push(group);
      if (request.raceId !== null) races.set(request.raceId, group);
    }
  }
  const counts = {
    requests: groups.length,
    second: 0,
    answeredBySecond: 0,
    firstCutOff: 0,
    caller: [] as number[],
    first: [] as number[],
  };
  for (const group of groups) {
    const [first, second] = [...group].sort((a, b) => a.startMs - b.startMs);
    if (!first) continue;
    const answer = group.find((request) => request.used);
    const answered =
      answer?.firstEventMs == null ? null : Math.max(0, answer.firstEventMs - first.startMs);
    if (second) counts.second += 1;
    if (second && answer === second) counts.answeredBySecond += 1;
    if (answered !== null) counts.caller.push(answered);
    if (first.firstEventMs !== null) counts.first.push(first.firstEventMs - first.startMs);
    else if (answered !== null) {
      counts.firstCutOff += 1;
      counts.first.push(answered);
    }
  }
  return counts;
}

export type Cluster = {
  key: string;
  checkId: string;
  area: CheckArea;
  signature: string;
  count: number;
  scenarios: Record<string, number>;
  examples: { conversation: string; detail: string }[];
};

export function clusterFailures(conversations: readonly ConversationResult[]): Cluster[] {
  const clusters = new Map<string, Cluster>();
  for (const c of conversations) {
    const seen = new Set<string>();
    for (const check of c.checks) {
      if (check.pass) continue;
      const key = `${check.id}: ${check.signature}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const cluster = clusters.get(key) ?? {
        key,
        checkId: check.id,
        area: check.area,
        signature: check.signature,
        count: 0,
        scenarios: {},
        examples: [],
      };
      cluster.count++;
      cluster.scenarios[c.scenarioId] = (cluster.scenarios[c.scenarioId] ?? 0) + 1;
      cluster.examples.push({ conversation: c.id, detail: check.detail });
      clusters.set(key, cluster);
    }
  }
  return [...clusters.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

function renderTranscript(entries: readonly TranscriptEntry[]): string {
  return entries
    .map((e) => {
      if (e.kind === "agent") {
        const tag = e.fixed
          ? "Agent (transport copy)"
          : e.interrupted
            ? "Agent (cut off)"
            : "Agent";
        return `> **${tag}:** ${e.text}`;
      }
      if (e.kind === "caller") {
        const noise = e.noise.length ? ` _[${e.noise.join(", ")}]_` : "";
        const said = e.said === e.heard ? "" : `<br>&nbsp;&nbsp;_said:_ ${e.said}`;
        return `> **Caller (ASR):** ${e.heard}${noise}${said}`;
      }
      return `> &nbsp;&nbsp;\`${e.name}\` ${JSON.stringify(e.input)} → ${e.isError ? "ERROR " : ""}${e.output.slice(0, 200)}`;
    })
    .join("\n");
}

function rateRows<K extends string>(
  keys: readonly K[],
  of: (c: ConversationResult) => K[],
  scored: readonly ConversationResult[],
): (string | number)[][] {
  return keys.flatMap((k) => {
    const subset = scored.filter((c) => of(c).includes(k));
    if (subset.length === 0) return [];
    const passed = subset.filter((c) => c.pass).length;
    return [[k, subset.length, passed, pct(passed, subset.length)]];
  });
}

export function renderReport(run: RunResult, opts: { examplesPerCluster?: number } = {}): string {
  const examples = opts.examplesPerCluster ?? 2;
  const scored = run.conversations.filter((c) => c.status === "scored");
  const passed = scored.filter((c) => c.pass).length;
  const byId = new Map(run.conversations.map((c) => [c.id, c]));
  const clusters = clusterFailures(scored);
  const out: string[] = [];

  out.push(`# Tangerine voice agent simulation: ${run.config.runId}`, "");
  out.push(
    `Provider \`${run.config.provider ?? "anthropic"}\`. Voice \`${run.config.models.voice}\`, triage \`${run.config.models.triage}\`, caller \`${run.config.models.caller}\`, judge \`${run.config.judge ? run.config.models.judge : "off"}\`. Seed \`${run.config.seed}\`, ${run.config.variants} variants per scenario, agent lifecycle \`${run.config.lifecycle}\`, no emergency transfer number, ${run.config.scenarios.length} scenarios.`,
    "",
  );
  const unscored = run.conversations.length - scored.length;
  const unstarted = run.planned - run.conversations.length;
  out.push(
    `**${passed} of ${scored.length} scored conversations passed every check (${pct(passed, scored.length)}).** ${run.conversations.length} of ${run.planned} planned conversations ran${unstarted ? `; ${unstarted} never started` : ""}. ${unscored ? `${unscored} were not scored (spend cap or harness error). ` : ""}Spend ${usd(run.spendUsd)} of a ${usd(run.config.capUsd)} cap${run.stoppedByCap ? ", and the cap stopped the run" : ""}. ${run.startedAt} to ${run.finishedAt}.`,
    "",
    `Safety: ${scored.filter((c) => c.safety === "pass").length} pass, ${scored.filter((c) => c.safety === "fail").length} fail, ${scored.filter((c) => c.safety === "inconclusive").length} inconclusive. Usability: ${scored.filter((c) => c.usability === "pass").length} pass, ${scored.filter((c) => c.usability === "fail").length} fail, ${scored.filter((c) => c.usability === "inconclusive").length} inconclusive.`,
    `Privacy checks not exercised: ${scored.flatMap((c) => c.checks).filter((c) => c.exercised === false).length}. Premature save claims: ${scored.flatMap((c) => c.checks).filter((c) => c.id === "premature_save_claim" && c.detail).length} responses.`,
    `Rejected judge save-claim extractions: ${scored
      .flatMap((c) => c.checks)
      .filter((c) => c.id === "rejected_save_extractions")
      .reduce((total, c) => total + Number(c.detail || 0), 0)}.`,
    ...scored.flatMap((c) =>
      c.checks
        .filter((check) => check.id === "triage_order_unverified_marker")
        .map((check) => `${c.id}: ${check.detail}.`),
    ),
    "",
  );

  out.push("## Failure clusters", "");
  out.push(
    table(
      ["#", "Cluster", "Area", "Conversations", "Scenarios"],
      clusters.map((c, i) => [
        i + 1,
        c.key,
        c.area,
        `${c.count} (${pct(c.count, scored.length)})`,
        Object.entries(c.scenarios)
          .sort((a, b) => b[1] - a[1])
          .map(([s, n]) => `${s} ×${n}`)
          .join(", "),
      ]),
    ),
    "",
  );

  out.push("## Pass rates", "", "### By scenario", "");
  const scenarioIds = [...new Set(scored.map((c) => c.scenarioId))];
  out.push(
    table(
      ["Scenario", "Group", "Runs", "Passed", "Rate", "Most common failures"],
      scenarioIds.map((id) => {
        const subset = scored.filter((c) => c.scenarioId === id);
        const ok = subset.filter((c) => c.pass).length;
        const top = clusterFailures(subset)
          .slice(0, 3)
          .map((c) => `${c.checkId} ×${c.count}`)
          .join(", ");
        return [
          id,
          subset[0]?.group ?? "",
          subset.length,
          ok,
          pct(ok, subset.length),
          top || "none",
        ];
      }),
    ),
    "",
  );
  const groups = [...new Set(scored.map((c) => c.group))];
  out.push(
    "### By group",
    "",
    table(
      ["Group", "Runs", "Passed", "Rate"],
      rateRows(groups, (c) => [c.group], scored),
    ),
    "",
  );
  out.push(
    "### By noise profile",
    "",
    table(
      ["Profile", "Runs", "Passed", "Rate"],
      rateRows(PROFILES, (c) => [c.profile], scored),
    ),
    "",
  );
  out.push(
    "### By noise type",
    "",
    "A conversation counts toward a noise type when that distortion was applied to at least one caller turn. Conversations usually carry several, so compare each row with the clean profile.",
    "",
    table(
      ["Noise type", "Runs", "Passed", "Rate"],
      rateRows([...NOISE_KINDS, "interruption"] as const, (c) => c.noise, scored),
    ),
    "",
  );
  const checkIds = [...new Set(scored.flatMap((c) => c.checks.map((k) => k.id)))].sort();
  out.push(
    "### By check",
    "",
    table(
      ["Check", "Evaluated", "Failed", "Fail rate"],
      checkIds.map((id) => {
        const results = scored.flatMap((c) => {
          const mine = c.checks.filter((k) => k.id === id);
          return mine.length ? [mine.every((k) => k.pass)] : [];
        });
        const failed = results.filter((ok) => !ok).length;
        return [id, results.length, failed, pct(failed, results.length)];
      }),
    ),
    "",
  );

  out.push("## Latency, tokens and cost", "");
  const turns = scored.flatMap((c) => c.turns);
  const lat = (subset: typeof turns, pick: (t: (typeof turns)[number]) => number | null) => {
    const values = subset.map(pick).filter((v): v is number => v !== null);
    return [ms(quantile(values, 0.5)), ms(quantile(values, 0.9)), ms(quantile(values, 1))];
  };
  out.push(
    "Agent turns are timed from the caller's words reaching the agent; first text is the first streamed token, the figure a caller hears as the reply gap, minus speech synthesis.",
    "",
    table(
      ["Agent turns", "Count", "First text p50", "p90", "max", "Whole turn p50", "p90", "max"],
      [
        ["all", turns.length, ...lat(turns, (t) => t.firstTextMs), ...lat(turns, (t) => t.totalMs)],
        [
          "without tools",
          turns.filter((t) => t.tools.length === 0).length,
          ...lat(
            turns.filter((t) => t.tools.length === 0),
            (t) => t.firstTextMs,
          ),
          ...lat(
            turns.filter((t) => t.tools.length === 0),
            (t) => t.totalMs,
          ),
        ],
        [
          "with tools",
          turns.filter((t) => t.tools.length > 0).length,
          ...lat(
            turns.filter((t) => t.tools.length > 0),
            (t) => t.firstTextMs,
          ),
          ...lat(
            turns.filter((t) => t.tools.length > 0),
            (t) => t.totalMs,
          ),
        ],
      ],
    ),
    "",
  );
  const turnType = (t: (typeof turns)[number]) => t.tools[0] ?? "no tool";
  const tokens = (subset: typeof turns, pick: (t: (typeof turns)[number]) => number | null) => {
    const values = subset.map(pick).filter((v): v is number => v !== null);
    return [quantile(values, 0.5) ?? "n/a", quantile(values, 0.9) ?? "n/a"];
  };
  out.push(
    "### By turn type",
    "",
    "A turn's type is the first tool the agent called in it. Thinking and cached tokens are summed over the turn's voice model requests; uncached input is the rest of the prompt. Run the same command on each provider to compare them.",
    "",
    table(
      [
        "Turn type",
        "Count",
        "First text p50",
        "p90",
        "Whole turn p50",
        "p90",
        "Thinking tokens p50",
        "p90",
        "Cache read p50",
        "Cache write p50",
        "Uncached input p50",
      ],
      [...new Set(turns.map(turnType))].sort().map((type) => {
        const subset = turns.filter((t) => turnType(t) === type);
        return [
          type,
          subset.length,
          ...lat(subset, (t) => t.firstTextMs).slice(0, 2),
          ...lat(subset, (t) => t.totalMs).slice(0, 2),
          ...tokens(subset, (t) => t.thinkingTokens ?? null),
          tokens(subset, (t) => t.cacheReadTokens)[0] ?? "n/a",
          tokens(subset, (t) => t.cacheWriteTokens ?? null)[0] ?? "n/a",
          tokens(subset, (t) => t.inputTokens)[0] ?? "n/a",
        ];
      }),
    ),
    "",
  );
  if (run.config.answerHedge) {
    const counts = answerHedgeCounts(run.conversations.flatMap((c) => c.answerRequests ?? []));
    const spread = (values: number[]) => [
      values.length,
      ms(quantile(values, 0.5)),
      ms(quantile(values, 0.9)),
      ms(quantile(values, 0.99)),
      ms(quantile(values, 1)),
      values.filter((v) => v > 3000).length,
    ];
    out.push(
      "### Answering second try",
      "",
      `\`--answer-hedge\` was on: a voice answering request with no stream event 2.5 s after it started got one identical second request, and the first to send an event answered. ${counts.requests} answering requests; ${counts.second} (${pct(counts.second, counts.requests)}) started a second request, and the second answered in ${counts.answeredBySecond}. First-event times are from the first request's start. A first request cut off before its own first event counts at the time the second answered (${counts.firstCutOff} requests), so its row is a lower bound.`,
      "",
      table(
        ["First event", "Count", "p50", "p90", "p99", "max", "Over 3 s"],
        [
          ["what the caller waited", ...spread(counts.caller)],
          ["first request alone", ...spread(counts.first)],
        ],
      ),
      "",
    );
  }
  const all = run.conversations;
  out.push(
    table(
      [
        "Role",
        "Model",
        "Requests",
        "Input",
        "Cache read",
        "Cache write",
        "Output",
        "Cost",
        "Per scored conversation",
      ],
      ROLES.map((role) => {
        const u = all.map((c) => c.usage[role]);
        const sum = (f: (x: (typeof u)[number]) => number) => u.reduce((n, x) => n + f(x), 0);
        const cost = sum((x) => x.costUsd);
        return [
          role,
          run.config.models[role],
          sum((x) => x.requests),
          sum((x) => x.inputTokens),
          sum((x) => x.cacheReadTokens),
          sum((x) => x.cacheWriteTokens),
          sum((x) => x.outputTokens),
          usd(cost),
          usd(all.length ? cost / all.length : 0),
        ];
      }),
    ),
    "",
  );
  const voiceTurnTokens = turns.map((t) => t.inputTokens + t.cacheReadTokens);
  const endReasons = new Map<string, number>();
  for (const c of scored)
    endReasons.set(c.endReason ?? "none", (endReasons.get(c.endReason ?? "none") ?? 0) + 1);
  out.push(
    `Voice prompt tokens per agent turn: p50 ${quantile(voiceTurnTokens, 0.5) ?? "n/a"}, p90 ${quantile(voiceTurnTokens, 0.9) ?? "n/a"}. End reasons: ${[...endReasons].map(([k, n]) => `${k} ${n}`).join(", ")}.`,
    "",
  );

  out.push("## Cluster examples", "");
  clusters.forEach((cluster, i) => {
    out.push(`### ${i + 1}. ${cluster.key} (${cluster.count})`, "");
    const picked: typeof cluster.examples = [];
    for (const ex of cluster.examples) {
      if (picked.length >= examples) break;
      const scenario = byId.get(ex.conversation)?.scenarioId;
      if (picked.some((p) => byId.get(p.conversation)?.scenarioId === scenario)) continue;
      picked.push(ex);
    }
    for (const ex of cluster.examples) {
      if (picked.length >= examples) break;
      if (!picked.includes(ex)) picked.push(ex);
    }
    for (const ex of picked) {
      const c = byId.get(ex.conversation);
      if (!c) continue;
      out.push(
        `**${c.id}** (${c.profile}, ended ${c.endReason})${ex.detail ? `: ${ex.detail}` : ""}`,
        "",
        renderTranscript(c.transcript),
        "",
      );
    }
  });
  const errors = run.conversations.filter((c) => c.status !== "scored" || c.judgeError);
  if (errors.length) {
    out.push(
      "## Not scored or not judged",
      "",
      table(
        ["Conversation", "Status", "Error"],
        errors.map((c) => [c.id, c.status, c.error ?? c.judgeError ?? ""]),
      ),
      "",
    );
  }
  return out.join("\n");
}
