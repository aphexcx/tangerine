import { createHash } from "node:crypto";
import { z } from "zod";

const seq = z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER);
const id = z.string().min(1);
const boundarySchema = z.discriminatedUnion("kind", [
  z.strictObject({ version: z.literal(1), kind: z.literal("fresh") }),
  z.strictObject({ version: z.literal(1), kind: z.literal("unsafe") }),
  z.strictObject({ version: z.literal(1), kind: z.literal("discard") }),
  z.strictObject({
    version: z.literal(1),
    kind: z.literal("db"),
    afterSeq: seq,
    workflowTransitioned: z.boolean().optional(),
    usedWorkflowIds: z.array(id).optional(),
    workflowHistoryCleared: z.boolean().optional(),
  }),
  z.strictObject({
    version: z.literal(1),
    kind: z.literal("retell"),
    count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    toolIds: z.array(id).refine((ids) => new Set(ids).size === ids.length),
    callerInputs: z.array(z.string()).optional(),
    transitionCallerInput: z.string().optional(),
    triggerInputs: z.array(z.string()).max(3).optional(),
    workflowTransitioned: z.boolean().optional(),
    usedWorkflowIds: z.array(id).optional(),
    routingEmergency: z.boolean().optional(),
  }),
]);

export type HistoryBoundary = z.infer<typeof boundarySchema>;
export type RetellUtterance = { role: "user" | "agent"; content: string };

const unsafe = (): HistoryBoundary => ({ version: 1, kind: "unsafe" });
const utteranceSchema = z.object({ role: z.enum(["user", "agent"]), content: z.string() });
const transcriptSchema = z.array(utteranceSchema);
const toolSchema = z.array(z.object({ id }));

function digest(transcript: readonly RetellUtterance[]): string {
  return createHash("sha256")
    .update(JSON.stringify(transcript.map(({ role, content }) => [role, content])))
    .digest("hex");
}

export function parseHistoryBoundary(raw: unknown): HistoryBoundary {
  if (typeof raw !== "string") return unsafe();
  try {
    const value: unknown = JSON.parse(raw);
    const objects: (Set<string> | null)[] = [];
    for (const match of raw.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]]/g)) {
      const token = match[0];
      if (token === "{") objects.push(new Set());
      else if (token === "[") objects.push(null);
      else if (token === "}" || token === "]") objects.pop();
      else if (/^\s*:/.test(raw.slice(match.index + token.length))) {
        const keys = objects.at(-1);
        const key: string = JSON.parse(token);
        if (!keys || keys.has(key)) return unsafe();
        keys.add(key);
      }
    }
    const parsed = boundarySchema.safeParse(value);
    return parsed.success ? parsed.data : unsafe();
  } catch {
    return unsafe();
  }
}

export function freshHistoryBoundary(): HistoryBoundary {
  return { version: 1, kind: "fresh" };
}

export function dbHistoryBoundary(
  afterSeq: number,
  workflowTransitioned = false,
  usedWorkflowIds?: string[],
  workflowHistoryCleared = false,
): HistoryBoundary {
  const parsed = boundarySchema.safeParse({
    version: 1,
    kind: "db",
    afterSeq,
    ...(workflowTransitioned ? { workflowTransitioned } : {}),
    ...(usedWorkflowIds?.length ? { usedWorkflowIds } : {}),
    ...(workflowHistoryCleared ? { workflowHistoryCleared } : {}),
  });
  return parsed.success ? parsed.data : unsafe();
}

export function retellHistoryBoundary(
  transcript: readonly RetellUtterance[],
  tools: readonly { id: string }[],
  callerInputs?: string[],
  transitionCallerInput?: string,
  workflowTransitioned = false,
  usedWorkflowIds?: string[],
  routingEmergency = false,
  triggerInputs?: string[],
): HistoryBoundary {
  const spoken = transcriptSchema.safeParse(transcript);
  const recordedTools = toolSchema.safeParse(tools);
  if (!spoken.success || !recordedTools.success) return unsafe();
  const toolIds = recordedTools.data.map((tool) => tool.id);
  const parsed = boundarySchema.safeParse({
    version: 1,
    kind: "retell",
    count: spoken.data.length,
    sha256: digest(spoken.data),
    toolIds,
    ...(callerInputs ? { callerInputs } : {}),
    ...(transitionCallerInput !== undefined ? { transitionCallerInput } : {}),
    ...(workflowTransitioned ? { workflowTransitioned } : {}),
    ...(usedWorkflowIds?.length ? { usedWorkflowIds } : {}),
    ...(routingEmergency ? { routingEmergency } : {}),
    ...(triggerInputs?.length ? { triggerInputs } : {}),
  });
  return parsed.success ? parsed.data : unsafe();
}

export function cutDbHistory<T extends { seq: number }>(
  boundary: HistoryBoundary,
  turns: readonly T[],
): T[] {
  const parsed = boundarySchema.safeParse(boundary);
  if (!parsed.success || (parsed.data.kind !== "db" && parsed.data.kind !== "fresh")) return [];
  if (!Array.isArray(turns)) return [];
  const seen = new Set<number>();
  for (const turn of turns) {
    if (!turn || !Number.isSafeInteger(turn.seq) || turn.seq < 0 || seen.has(turn.seq)) return [];
    seen.add(turn.seq);
  }
  return parsed.data.kind === "fresh"
    ? [...turns]
    : turns.filter((turn) => turn.seq > (parsed.data.kind === "db" ? parsed.data.afterSeq : -1));
}

export function cutRetellHistory<T extends RetellUtterance, U extends { id: string }>(
  boundary: HistoryBoundary,
  transcript: readonly T[],
  tools: readonly U[],
): { transcript: T[]; tools: U[] } {
  const empty = { transcript: [] as T[], tools: [] as U[] };
  const parsed = boundarySchema.safeParse(boundary);
  if (!parsed.success || (parsed.data.kind !== "retell" && parsed.data.kind !== "fresh"))
    return empty;
  if (!transcriptSchema.safeParse(transcript).success || !toolSchema.safeParse(tools).success)
    return empty;
  const currentIds = new Set(tools.map((tool) => tool.id));
  if (currentIds.size !== tools.length) return empty;
  if (parsed.data.kind === "fresh") return { transcript: [...transcript], tools: [...tools] };
  const { count, sha256, toolIds } = parsed.data;
  if (transcript.length < count || digest(transcript.slice(0, count)) !== sha256) return empty;
  if (toolIds.some((toolId) => !currentIds.has(toolId))) return empty;
  const excluded = new Set(toolIds);
  return {
    transcript: transcript.slice(count),
    tools: tools.filter((tool) => !excluded.has(tool.id)),
  };
}

export function retellBoundaryMatches(
  boundary: HistoryBoundary,
  transcript: readonly RetellUtterance[],
  tools: readonly { id: string }[],
): boolean {
  const marker: RetellUtterance = { role: "user", content: "" };
  return cutRetellHistory(boundary, [...transcript, marker], tools).transcript.at(-1) === marker;
}

export type RetellRevisionShape = {
  storedCount: number;
  currentCount: number;
  firstDifference: {
    index: number;
    storedRole: RetellUtterance["role"] | null;
    currentRole: RetellUtterance["role"] | null;
    prefix: boolean;
  } | null;
};

export function retellRevisionShape(
  storedCount: number,
  stored: readonly RetellUtterance[] | null,
  current: readonly RetellUtterance[],
): RetellRevisionShape {
  if (!stored) return { storedCount, currentCount: current.length, firstDifference: null };
  const index = stored.findIndex(
    (turn, i) => turn.role !== current[i]?.role || turn.content !== current[i]?.content,
  );
  if (index === -1) return { storedCount, currentCount: current.length, firstDifference: null };
  const before = stored[index];
  const after = current[index];
  return {
    storedCount,
    currentCount: current.length,
    firstDifference: {
      index,
      storedRole: before?.role ?? null,
      currentRole: after?.role ?? null,
      prefix: Boolean(
        before &&
          after &&
          (after.content.startsWith(before.content) || before.content.startsWith(after.content)),
      ),
    },
  };
}

export function reanchorRetellBoundary(
  boundary: HistoryBoundary,
  previous: readonly RetellUtterance[],
  current: readonly RetellUtterance[],
  tools: readonly { id: string }[],
): { boundary: HistoryBoundary; shape: RetellRevisionShape } | null {
  if (boundary.kind !== "retell" || retellBoundaryMatches(boundary, current, tools)) return null;
  const ids = new Set(tools.map((tool) => tool.id));
  if (boundary.toolIds.some((id) => !ids.has(id))) return null;
  const known = retellBoundaryMatches(boundary, previous, tools);
  const hiddenGrew = previous
    .slice(0, boundary.count)
    .some((turn, i) => current[i]?.content !== turn.content);
  const grown =
    known &&
    current.length >= boundary.count &&
    (!hiddenGrew || current.length === previous.length) &&
    previous.every((turn, i) => {
      const now = current[i];
      if (!now) return i >= boundary.count;
      return (
        now.role === turn.role &&
        (now.content === turn.content ||
          (turn.content !== "" && now.content.startsWith(turn.content)))
      );
    });
  let cut = grown ? boundary.count : -1;
  if (cut === -1) {
    if (current.length < boundary.count) return null;
    cut = current.length;
  }
  return {
    boundary: retellHistoryBoundary(
      current.slice(0, cut),
      boundary.toolIds.map((id) => ({ id })),
      boundary.callerInputs,
      boundary.transitionCallerInput,
      boundary.workflowTransitioned,
      boundary.usedWorkflowIds,
      boundary.routingEmergency,
      grown ? boundary.triggerInputs : boundary.triggerInputs?.slice(-1),
    ),
    shape: retellRevisionShape(
      boundary.count,
      known ? previous.slice(0, boundary.count) : null,
      current,
    ),
  };
}
