import type { FixtureEntry, Json } from "./server.js";

export type OpeningOrder = "router-first" | "stream-first";
export type OpeningKind = "router" | "hold";

export function openingRequest(body: Json): { kind: OpeningKind; callerText: string } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const messages = body.messages;
  if (!Array.isArray(messages)) return null;
  const last = messages.at(-1);
  if (!last || typeof last !== "object" || Array.isArray(last) || typeof last.content !== "string")
    return null;
  const tools = body.tools;
  if (
    Array.isArray(tools) &&
    tools.some((t) => t && typeof t === "object" && !Array.isArray(t) && t.name === "route")
  ) {
    try {
      const input = JSON.parse(last.content);
      return typeof input.callerJustSaid === "string"
        ? { kind: "router", callerText: input.callerJustSaid }
        : null;
    } catch {
      return null;
    }
  }
  return body.stream === true && messages.length === 3 && last.role === "user"
    ? { kind: "hold", callerText: last.content }
    : null;
}

export function openingFixtures(entries: readonly FixtureEntry[], callerText: string) {
  return entries.filter((entry) => openingRequest(entry.request)?.callerText === callerText);
}

export class OpeningSchedule {
  readonly arrivals = new Set<OpeningKind>();
  winner: "router" | "stream" | null = null;
  routerOutcome: string | null = null;
  private changed = new Set<() => void>();

  constructor(
    readonly callId: string,
    readonly callerText: string,
    readonly order: OpeningOrder,
  ) {}

  arrive(kind: OpeningKind) {
    this.arrivals.add(kind);
    this.notify();
  }

  decide(winner: "router" | "stream", routerOutcome: string | null) {
    this.winner = winner;
    this.routerOutcome = routerOutcome;
    this.notify();
  }

  private notify() {
    for (const resolve of this.changed) resolve();
    this.changed.clear();
  }

  async ready(kind: OpeningKind, signal: AbortSignal): Promise<boolean> {
    while (!signal.aborted) {
      if (this.order === "router-first") {
        if (kind === "router" && this.arrivals.has("hold")) return true;
        if (kind === "hold" && this.winner === "router" && this.routerOutcome !== "workflow")
          return true;
      } else {
        if (kind === "hold" && this.arrivals.has("router")) return true;
        if (kind === "router" && this.winner === "stream") return true;
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          this.changed.delete(done);
          signal.removeEventListener("abort", done);
          resolve();
        };
        this.changed.add(done);
        signal.addEventListener("abort", done, { once: true });
        if (signal.aborted) done();
      });
    }
    return false;
  }

  problem(): string | null {
    if (this.winner !== (this.order === "router-first" ? "router" : "stream"))
      return `opening-order-mismatch: ${this.callId} expected ${this.order}, observed ${this.winner ?? "no decision"}`;
    if (this.arrivals.size !== 2)
      return `missing-opening-request: ${this.callId} expected router and hold`;
    return null;
  }
}
