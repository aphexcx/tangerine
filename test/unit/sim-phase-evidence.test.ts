import { describe, expect, it } from "vitest";
import { phasePersistedTurns } from "../../sim/conversation.js";

type Turn = Parameters<typeof phasePersistedTurns>[0][number];
const turn = (id: string, seq: number, role: Turn["role"], content: string): Turn => ({
  id,
  seq,
  role,
  content,
  callId: "call",
  lang: null,
  interrupted: false,
  toolName: null,
  toolInput: null,
  toolOutput: null,
  durationMs: null,
  createdAt: new Date(0),
});

describe("phase persisted turns", () => {
  it("uses retained tool identities and spoken prefix after reconciliation renumbers rows", () => {
    const before = [turn("a", 0, "caller", "Hello"), turn("tool", 1, "tool", "old")];
    const after = [
      turn("new-a", 0, "caller", "Hello"),
      turn("new-tool", 1, "tool", "private canary"),
      turn("tool", 2, "tool", "old"),
      turn("new-b", 3, "agent", "Reply"),
    ];
    const evidence = phasePersistedTurns(before, after);
    expect(evidence?.map((row) => JSON.parse(row).id)).toEqual(["new-tool", "new-b"]);
  });
  it("returns inconclusive when the spoken boundary cannot be reconciled", () => {
    expect(
      phasePersistedTurns([turn("a", 0, "caller", "Hello")], [turn("b", 0, "caller", "Changed")]),
    ).toBeNull();
    expect(phasePersistedTurns([turn("a", 0, "caller", "Hello")], [])).toBeNull();
  });
});
