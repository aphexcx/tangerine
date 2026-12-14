import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { Cell, Harness } from "./cell.js";

const decision = z.object({
  msg: z.literal("opening race decided"),
  callId: z.string(),
  winner: z.enum(["router", "stream"]),
  routerOutcome: z.string().nullable(),
});

export function watchOpeningDecisions(cell: Cell, harness: Harness) {
  const child = spawn("docker", ["logs", "--follow", cell.container], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pending = new Set<Promise<void>>();
  const problems: string[] = [];
  child.on("error", () => problems.push("opening-observer-failed: could not follow cell logs"));
  const readers = [child.stdout, child.stderr].map((input) => createInterface({ input }));
  for (const reader of readers)
    reader.on("line", (line) => {
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        return;
      }
      const parsed = decision.safeParse(raw);
      if (!parsed.success) return;
      const event = parsed.data;
      const task = (async () => {
        const [call] = cell.query<{ id: string }>(
          "select provider_call_id as id from calls where id = ?",
          event.callId,
        );
        if (!call) throw new Error("opening-observer-failed: decision has no call");
        const response = await fetch(`${harness.fakesUrl}/__verify/opening/decision`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-verify-token": harness.controlToken },
          body: JSON.stringify({
            callId: call.id,
            winner: event.winner,
            routerOutcome: event.routerOutcome,
          }),
        });
        if (!response.ok) throw new Error("opening-observer-failed: decision refused");
      })().catch((error) => {
        problems.push(error instanceof Error ? error.message : String(error));
      });
      pending.add(task);
      void task.finally(() => pending.delete(task));
    });
  return {
    problems,
    async close() {
      for (const reader of readers) reader.close();
      child.kill();
      await Promise.all(pending);
    },
  };
}
