import { describe, expect, it } from "vitest";
import {
  cutDbHistory,
  cutRetellHistory,
  dbHistoryBoundary,
  freshHistoryBoundary,
  parseHistoryBoundary,
  reanchorRetellBoundary,
  retellHistoryBoundary,
} from "../../src/channels/history-boundary.js";

const oldTranscript = [
  { role: "user" as const, content: "old" },
  { role: "agent" as const, content: "reply" },
];
const newUtterance = { role: "user" as const, content: "new" };
const oldTool = { id: "old-tool", seq: 2, createdAt: 200 };
const newTool = { id: "new-tool", seq: 0, createdAt: 100 };
const empty = { transcript: [], tools: [] };

describe("split trigger inputs", () => {
  const before = [
    { role: "agent" as const, content: "How can I help?" },
    { role: "user" as const, content: "My name is Sam." },
    { role: "agent" as const, content: "Thanks." },
    { role: "user" as const, content: "Connect me to the leasing office." },
    { role: "user" as const, content: "please." },
  ];
  const boundary = retellHistoryBoundary(
    before,
    [],
    ["My name is Sam.", "Connect me to the leasing office.", "please."],
    "please.",
    true,
    [],
    false,
    ["Connect me to the leasing office.", "please."],
  );

  it("keeps the split trigger when the last caller entry only grows", () => {
    const grown = [...before.slice(0, 4), { role: "user" as const, content: "please. Thanks." }];
    const next = reanchorRetellBoundary(boundary, before, grown, []);
    expect(next?.boundary).toMatchObject({
      triggerInputs: ["Connect me to the leasing office.", "please."],
    });
  });

  it("keeps only the last trigger entry when a hidden entry was revised", () => {
    const revised = [
      before[0],
      { role: "user" as const, content: "My name is Sam Lee." },
      ...before.slice(2),
    ].filter((turn) => turn !== undefined);
    const next = reanchorRetellBoundary(boundary, before, revised, []);
    expect(next?.boundary.kind).toBe("retell");
    expect(next?.boundary).toMatchObject({ triggerInputs: ["please."] });
  });

  it("refuses more than three trigger entries", () => {
    expect(
      parseHistoryBoundary(JSON.stringify({ ...boundary, triggerInputs: ["a", "b", "c", "d"] }))
        .kind,
    ).toBe("unsafe");
  });
});

describe("durable history boundaries", () => {
  describe("reanchoring a Retell boundary after a provider revision", () => {
    const user = (content: string) => ({ role: "user" as const, content });
    const agent = (content: string) => ({ role: "agent" as const, content });
    const doYou = user("PRIVATE do you");
    const greeting = agent("PRIVATE greeting");
    const floorPlan = user("PRIVATE have a floor plan");
    const reply = agent("After reply");
    const answer = user("After answer");
    const prefix = [doYou, greeting, floorPlan];
    const post = [reply, answer];
    const later = user("Later question");
    const tools = [oldTool, newTool];
    const boundary = retellHistoryBoundary(prefix, [oldTool], ["PRIVATE do you"], undefined, true, [
      "availability_answers",
    ]);
    const visible = (current: { role: "user" | "agent"; content: string }[]) => {
      const next = reanchorRetellBoundary(boundary, [...prefix, ...post], current, tools);
      if (!next) throw new Error("not reanchored");
      expect(next.boundary).toMatchObject({
        toolIds: ["old-tool"],
        callerInputs: ["PRIVATE do you"],
        workflowTransitioned: true,
        usedWorkflowIds: ["availability_answers"],
      });
      const cut = cutRetellHistory(next.boundary, current, tools);
      expect(cut.tools).toEqual([newTool]);
      expect(JSON.stringify(cut.transcript)).not.toContain("PRIVATE");
      return { cut: cut.transcript, shape: next.shape };
    };

    it("keeps the cut when an open caller turn inside the prefix keeps growing", () => {
      const { cut, shape } = visible([
        doYou,
        greeting,
        user("PRIVATE have a floor plan called Juniper"),
        ...post,
      ]);
      expect(cut).toEqual(post);
      expect(shape).toEqual({
        storedCount: 3,
        currentCount: 5,
        firstDifference: { index: 2, storedRole: "user", currentRole: "user", prefix: true },
      });
    });

    it("keeps the cut when several hidden turns grow, including an interrupted greeting", () => {
      expect(
        visible([
          user("PRIVATE do you have"),
          agent("PRIVATE greeting, completed"),
          floorPlan,
          reply,
          user("After answer and more"),
        ]).cut,
      ).toEqual([reply, user("After answer and more")]);
    });

    it("hides everything after an insertion, split, merge or rewrite inside the prefix", () => {
      for (const current of [
        [agent("PRIVATE intro"), ...prefix, ...post, later],
        [greeting, doYou, floorPlan, ...post],
        [doYou, greeting, user("PRIVATE have a"), user("PRIVATE floor plan"), ...post],
        [user("PRIVATE do you have a floor plan"), greeting, ...post, later],
        [doYou, greeting, user("PRIVATE half a floor plan"), ...post],
      ])
        expect(visible(current).cut).toEqual([]);
    });

    it("does not keep the cut when a turn inserted inside the prefix looks like growth", () => {
      const stored = [agent("PRIVATE hi"), user("PRIVATE yes")];
      const inserted = [
        agent("PRIVATE hi"),
        user("PRIVATE yes, the sink"),
        user("PRIVATE yes"),
        agent("Okay."),
      ];
      const next = reanchorRetellBoundary(
        retellHistoryBoundary(stored, []),
        [...stored, agent("Okay.")],
        inserted,
        [],
      );
      expect(next && cutRetellHistory(next.boundary, inserted, []).transcript).toEqual([]);
    });

    it("does not place the cut from turns that resemble the ones after it", () => {
      const ok = agent("Okay.");
      const stored = [user("PRIVATE leak"), agent("PRIVATE Okay. Anything else?")];
      const split = [
        user("PRIVATE le"),
        user("PRIVATE ak"),
        agent("PRIVATE Okay. Anything else?"),
        agent("Ok"),
      ];
      const next = reanchorRetellBoundary(
        retellHistoryBoundary(stored, []),
        [...stored, ok],
        split,
        [],
      );
      expect(next && cutRetellHistory(next.boundary, split, []).transcript).toEqual([]);
    });

    it("hides everything when a hidden turn grows in the same sync that adds turns", () => {
      expect(
        visible([doYou, greeting, user("PRIVATE have a floor plan called Juniper"), ...post, later])
          .cut,
      ).toEqual([]);
      const chains = [
        {
          stored: [agent("PRIVATE hi"), user("PRIVATE yes")],
          previous: [agent("PRIVATE hi"), user("PRIVATE yes")],
          current: [
            agent("PRIVATE hi"),
            user("PRIVATE yes, the sink"),
            agent("Okay"),
            user("PRIVATE yes"),
          ],
        },
        {
          stored: [user("PRIVATE q"), agent("PRIVATE order 123")],
          previous: [user("PRIVATE q"), agent("PRIVATE order 123")],
          current: [
            user("PRIVATE q"),
            agent("PRIVATE order 123 placed"),
            user("ok"),
            agent("PRIVATE order 123"),
          ],
        },
        {
          stored: [agent("PRIVATE hi"), user("PRIVATE yes")],
          previous: [agent("PRIVATE hi"), user("PRIVATE yes"), agent("Okay")],
          current: [
            agent("PRIVATE hi"),
            user("PRIVATE yes, the sink"),
            agent("Okay"),
            user("PRIVATE yes"),
          ],
        },
        {
          stored: [agent("PRIVATE hi"), user("PRIVATE yes")],
          previous: [agent("PRIVATE hi"), user("PRIVATE yes")],
          current: [agent("PRIVATE hi"), user("PRIVATE yes, the sink"), user("PRIVATE Yes.")],
        },
        {
          stored: [user("PRIVATE a"), user("PRIVATE b")],
          previous: [user("PRIVATE a"), user("PRIVATE b"), user("PRIVATE a")],
          current: [
            user("PRIVATE a, more"),
            user("PRIVATE b, more"),
            user("PRIVATE a"),
            user("PRIVATE b"),
          ],
        },
        {
          stored: [agent("PRIVATE hi"), user("PRIVATE yes")],
          previous: [agent("PRIVATE hi"), user("PRIVATE yes")],
          current: [agent("PRIVATE hi"), user("PRIVATE yes, the sink"), user("PRIVATE yes")],
        },
        {
          stored: [user("PRIVATE abc"), user("PRIVATE ab"), user("PRIVATE a")],
          previous: [user("PRIVATE abc"), user("PRIVATE ab"), user("PRIVATE a")],
          current: [
            user("PRIVATE abcd"),
            user("PRIVATE abc"),
            user("PRIVATE ab"),
            user("PRIVATE a"),
          ],
        },
        {
          stored: [agent("PRIVATE hi"), user("PRIVATE yes please")],
          previous: [agent("PRIVATE hi"), user("PRIVATE yes please"), user("PRIVATE yes")],
          current: [
            agent("PRIVATE hi"),
            user("PRIVATE yes please now"),
            user("PRIVATE yes please"),
            user("PRIVATE yes"),
          ],
        },
      ];
      for (const { stored, previous, current } of chains) {
        const next = reanchorRetellBoundary(
          retellHistoryBoundary(stored, []),
          previous,
          current,
          [],
        );
        expect(next && cutRetellHistory(next.boundary, current, []).transcript).toEqual([]);
      }
    });

    it("hides everything it cannot place", () => {
      const revised = [user("PRIVATE do"), greeting, floorPlan];
      const noAgentAfterCut = reanchorRetellBoundary(
        boundary,
        [...prefix, answer],
        [...revised, answer, later],
        tools,
      );
      expect(
        noAgentAfterCut &&
          cutRetellHistory(noAgentAfterCut.boundary, [...revised, answer, later], tools).transcript,
      ).toEqual([]);
      const unknownPrevious = reanchorRetellBoundary(boundary, [], [...revised, ...post], tools);
      expect(unknownPrevious?.shape.firstDifference).toBeNull();
      expect(
        unknownPrevious &&
          cutRetellHistory(unknownPrevious.boundary, [...revised, ...post], tools).transcript,
      ).toEqual([]);
      const rewrittenReply = [...revised, agent("After reply, revised"), answer];
      const lost = reanchorRetellBoundary(boundary, [...prefix, ...post], rewrittenReply, tools);
      expect(lost && cutRetellHistory(lost.boundary, rewrittenReply, tools).transcript).toEqual([]);
    });

    it("leaves the boundary alone when nothing changed, a tool is missing or turns were dropped", () => {
      const previous = [...prefix, ...post];
      expect(reanchorRetellBoundary(boundary, previous, [...previous, later], tools)).toBeNull();
      expect(
        reanchorRetellBoundary(
          boundary,
          previous,
          [user("PRIVATE do"), ...prefix.slice(1)],
          [newTool],
        ),
      ).toBeNull();
      expect(reanchorRetellBoundary(boundary, previous, [user("PRIVATE do")], tools)).toBeNull();
      expect(reanchorRetellBoundary(freshHistoryBoundary(), previous, [later], tools)).toBeNull();
    });
  });
  it("round trips valid boundaries and refuses missing, legacy and malformed JSON", () => {
    for (const boundary of [
      freshHistoryBoundary(),
      dbHistoryBoundary(3),
      retellHistoryBoundary(oldTranscript, [oldTool]),
      dbHistoryBoundary(3, true, ["request_status"]),
      retellHistoryBoundary(oldTranscript, [oldTool], ["old"], "old", true, ["request_status"]),
    ]) {
      expect(parseHistoryBoundary(JSON.stringify(boundary))).toEqual(boundary);
    }
    for (const raw of [
      null,
      undefined,
      "",
      "null",
      "{}",
      "{",
      '{"kind":"fresh"}',
      '{"version":2,"kind":"fresh"}',
      '{"version":1,"kind":"fresh","extra":true}',
      '{"version":1,"kind":"unsafe","kind":"fresh"}',
      '{"version":1,"kind":"fresh","k\\u0069nd":"fresh"}',
      '{"version":1,"kind":"db","afterSeq":-2}',
      '{"version":1,"kind":"db","afterSeq":1.5}',
      '{"version":1,"kind":"db","afterSeq":9007199254740992}',
      '{"version":1,"kind":"retell","count":0,"sha256":"bad","toolIds":[]}',
    ]) {
      expect(parseHistoryBoundary(raw)).toEqual({ version: 1, kind: "unsafe" });
    }
  });

  it("only permits fresh history when explicitly marked and validates database sequences", () => {
    const turns = [{ seq: 0 }, { seq: 2 }, { seq: 4 }];
    expect(cutDbHistory(freshHistoryBoundary(), turns)).toEqual(turns);
    expect(cutDbHistory(dbHistoryBoundary(2), turns)).toEqual([{ seq: 4 }]);
    expect(cutDbHistory(dbHistoryBoundary(-1), turns)).toEqual(turns);
    expect(cutDbHistory(parseHistoryBoundary(null), turns)).toEqual([]);
    expect(cutDbHistory(dbHistoryBoundary(Number.NaN), turns)).toEqual([]);
    expect(cutDbHistory(dbHistoryBoundary(0), [{ seq: 1 }, { seq: 1 }])).toEqual([]);
    expect(cutDbHistory(freshHistoryBoundary(), [{ seq: -1 }])).toEqual([]);
  });

  it("validates the exact Retell prefix and excludes snapshotted tool IDs despite renumbering", () => {
    const boundary = retellHistoryBoundary(oldTranscript, [oldTool]);
    expect(
      cutRetellHistory(
        boundary,
        [...oldTranscript, newUtterance],
        [newTool, { ...oldTool, seq: 8 }],
      ),
    ).toEqual({
      transcript: [newUtterance],
      tools: [newTool],
    });
    expect(cutRetellHistory(boundary, oldTranscript.slice(0, 1), [oldTool])).toEqual(empty);
    expect(
      cutRetellHistory(
        boundary,
        [
          { role: "user", content: "edited" },
          { role: "agent", content: "reply" },
        ],
        [oldTool],
      ),
    ).toEqual(empty);
    expect(
      cutRetellHistory(
        boundary,
        [
          { role: "agent", content: "old" },
          { role: "agent", content: "reply" },
        ],
        [oldTool],
      ),
    ).toEqual(empty);
    expect(cutRetellHistory(boundary, [...oldTranscript, newUtterance], [newTool])).toEqual(empty);
    expect(cutRetellHistory(boundary, oldTranscript, [oldTool, oldTool])).toEqual(empty);
  });

  it("fails closed across source types and invalid inputs", () => {
    const boundary = retellHistoryBoundary([], []);
    expect(cutRetellHistory(boundary, [newUtterance], [newTool])).toEqual({
      transcript: [newUtterance],
      tools: [newTool],
    });
    expect(cutRetellHistory(freshHistoryBoundary(), oldTranscript, [oldTool])).toEqual({
      transcript: oldTranscript,
      tools: [oldTool],
    });
    expect(cutRetellHistory(dbHistoryBoundary(0), oldTranscript, [oldTool])).toEqual(empty);
    expect(cutDbHistory(boundary, [oldTool])).toEqual([]);
    expect(
      cutRetellHistory(retellHistoryBoundary(oldTranscript, [oldTool, oldTool]), oldTranscript, [
        oldTool,
      ]),
    ).toEqual(empty);
    expect(cutRetellHistory(boundary, [{ role: "user", content: 3 }] as never, [newTool])).toEqual(
      empty,
    );
  });
});
