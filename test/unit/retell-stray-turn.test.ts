import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent, VoiceAgentFactory } from "../../src/agent/types.js";
import type { CallStore } from "../../src/calls/store.js";
import { parseRetellRequest, type Utterance } from "../../src/retell/protocol.js";
import { RetellSession } from "../../src/retell/session.js";
import { callerSound, strayCallerTurn } from "../../src/retell/stray-turn.js";

const cutBy = (heard: string) =>
  `[Only ${heard} came through while you were speaking, and it cut you off. It is not an answer. Say again, in full, only the sentence it cut off, not what you said before it, and leave out any apology in it. Do not apologize, mention confusion, or say you missed anything.]`;
const CUT_BY_NOISE = cutBy("background noise");
const CUT_BY_OKAY = cutBy('"Okay."');
const overFiller = (heard: string) =>
  `[While you were saying a short hold phrase, only ${heard} came through from the caller. It is not a new request and nothing went wrong. Do not say a hold phrase again. Give the reply you were about to give to the caller's last real turn, taking those words into account only if they change it. Do not apologize, mention confusion, or say you missed anything.]`;
const UNCLEAR =
  '[The caller\'s words could not be made out. Reply with one short question asking them to say that again, such as "Could you say that again?" Start with the question itself, with no "sorry" or other apology.]';
const UNCLEAR_AGAIN =
  '[The caller\'s words still could not be made out. Do not ask them to repeat again. Reply with only your last question, asked again in simpler words, with no "sorry" or other apology.]';

const OPENING: Utterance[] = [
  { role: "agent", content: "Thanks for calling the maintenance line. How can I help?" },
  { role: "user", content: "I have a maintenance issue. " },
  { role: "agent", content: "Sure, one moment. Thanks. What's going on?" },
  { role: "user", content: "My kitchen sink is leaking. " },
];
const CUT_QUESTION: Utterance = { role: "agent", content: "Got it. How bad is the " };
const FULL_QUESTION: Utterance = {
  role: "agent",
  content: "Got it. Is it a slow drip, or is water pooling?",
};
const NOISE: Utterance = { role: "user", content: "(unintelligible audio)" };

describe("caller sounds", () => {
  it.each([
    ["(unintelligible audio)", "noise"],
    ["(inaudible)", "noise"],
    ["[noise]", "noise"],
    ["", "noise"],
    ["... ", "noise"],
    ["Okay.", "backchannel"],
    ["okay ", "backchannel"],
    ["Mm-hm.", "backchannel"],
    ["Uh-huh.", "backchannel"],
    ["Yeah, yeah.", "backchannel"],
    ["Yes.", "backchannel"],
    ["All right.", "backchannel"],
    ["Sorry.", "backchannel"],
    ["Sorry?", "backchannel"],
    ["No.", null],
    ["Say again?", null],
    ["Okay, it is flooding.", null],
    ["Yes, unit four.", null],
    ["Okay okay okay okay.", null],
  ])("classifies %j as %s", (content, expected) => {
    expect(callerSound(content)).toBe(expected);
  });
});

describe("stray caller turns", () => {
  it("re-asks the cut-off question after noise, as on the staging call", () => {
    expect(strayCallerTurn([...OPENING, CUT_QUESTION, NOISE])).toEqual({
      kind: "cut_off",
      text: CUT_BY_NOISE,
    });
  });

  it("re-asks the cut-off question after a bare backchannel, quoting it", () => {
    expect(strayCallerTurn([...OPENING, CUT_QUESTION, { role: "user", content: "Okay." }])).toEqual(
      { kind: "cut_off", text: CUT_BY_OKAY },
    );
    expect(
      strayCallerTurn([...OPENING, CUT_QUESTION, NOISE, { role: "user", content: "Okay." }]),
    ).toEqual({ kind: "cut_off", text: CUT_BY_OKAY });
  });

  it("leaves a bare yes or okay after a finished question as the answer", () => {
    for (const content of ["Yes.", "Okay.", "Mm-hm."])
      expect(strayCallerTurn([...OPENING, FULL_QUESTION, { role: "user", content }])).toBeNull();
  });

  it("leaves real speech after a cut-off to the model", () => {
    expect(
      strayCallerTurn([...OPENING, CUT_QUESTION, { role: "user", content: "It is flooding." }]),
    ).toBeNull();
    expect(
      strayCallerTurn([...OPENING, CUT_QUESTION, NOISE, { role: "user", content: "Say again?" }]),
    ).toBeNull();
  });

  it("asks once, neutrally, when a finished question gets unintelligible audio", () => {
    expect(strayCallerTurn([...OPENING, FULL_QUESTION, NOISE])).toEqual({
      kind: "unclear",
      text: UNCLEAR,
    });
  });

  it("does not ask to repeat twice in a row", () => {
    expect(
      strayCallerTurn([
        ...OPENING,
        FULL_QUESTION,
        NOISE,
        { role: "agent", content: "Could you say that again?" },
        NOISE,
      ]),
    ).toEqual({ kind: "unclear_again", text: UNCLEAR_AGAIN });
  });

  it("goes on with the reply when a sound or fragment comes over a hold phrase", () => {
    for (const content of ["One moment. ", "Still working on that. "]) {
      expect(strayCallerTurn([...OPENING, { role: "agent", content }, NOISE])).toEqual({
        kind: "filler_cut_off",
        text: overFiller("background noise"),
      });
      expect(
        strayCallerTurn([
          ...OPENING,
          { role: "agent", content },
          { role: "user", content: "Okay." },
        ]),
      ).toEqual({ kind: "filler_cut_off", text: overFiller('"Okay."') });
    }
  });

  it("treats a cut-off hold phrase as a hold phrase, not a sentence to repeat", () => {
    for (const [agent, caller] of [
      ["Still working ", "Sure."],
      ["Still working on ", "Okay."],
      ["One moment", "Okay."],
    ] as const)
      expect(
        strayCallerTurn([
          ...OPENING,
          { role: "agent", content: agent },
          { role: "user", content: caller },
        ]),
      ).toEqual({ kind: "filler_cut_off", text: overFiller(JSON.stringify(caller)) });
  });

  it("goes on with the reply when the caller's words over a hold phrase stop short", () => {
    expect(
      strayCallerTurn([
        ...OPENING.slice(0, 3),
        { role: "user", content: "Bedroom light is out. " },
        { role: "agent", content: "One moment. " },
        { role: "user", content: "Is that " },
      ]),
    ).toEqual({ kind: "filler_cut_off", text: overFiller('"Is that"') });
  });

  it("hears real speech over a hold phrase", () => {
    for (const content of [
      "Actually it's the kitchen too.",
      "It's the kitchen, the bedroom and the living room ",
      "No.",
      "Kitchen too.",
      "Could you say that again?",
      "Unit 101",
      "I smell gas",
      "There's smoke",
    ])
      expect(
        strayCallerTurn([
          ...OPENING,
          { role: "agent", content: "One moment. " },
          { role: "user", content },
        ]),
      ).toBeNull();
  });

  it("re-asks the cut-off sentence when the caller only says sorry over it", () => {
    for (const heard of ["Sorry.", "Sorry?"])
      expect(strayCallerTurn([...OPENING, CUT_QUESTION, { role: "user", content: heard }])).toEqual(
        { kind: "cut_off", text: cutBy(JSON.stringify(heard)) },
      );
  });

  it("leaves a real request to repeat after a cut-off to the model", () => {
    expect(
      strayCallerTurn([
        ...OPENING,
        CUT_QUESTION,
        { role: "user", content: "Could you say that again?" },
      ]),
    ).toBeNull();
  });

  it("leaves life-safety questions to the safety rules", () => {
    expect(
      strayCallerTurn([...OPENING, { role: "agent", content: "Do you smell gas or " }, NOISE]),
    ).toBeNull();
    expect(
      strayCallerTurn([
        ...OPENING,
        { role: "agent", content: "Is a smoke alarm going off right now?" },
        NOISE,
      ]),
    ).toBeNull();
  });

  it("needs a caller turn after an agent turn", () => {
    expect(strayCallerTurn([CUT_QUESTION])).toBeNull();
    expect(strayCallerTurn([NOISE])).toBeNull();
  });
});

describe("Retell session caller text", () => {
  async function callerText(
    transcript: (Utterance & { words?: unknown })[],
    interaction = "response_required",
    events: AgentEvent[] = [],
  ): Promise<{
    text: unknown;
    logs: Record<string, unknown>[];
    spoken: string;
    context: unknown;
  }> {
    const respond = vi.fn(async function* (_text: string) {
      for (const event of events) yield event;
    });
    const create = vi.fn((_ctx: unknown) => ({
      respond,
      interrupted: vi.fn(),
      noteDtmf: vi.fn(),
    }));
    const send = vi.fn();
    const logs: Record<string, unknown>[] = [];
    const store = {
      syncRetellTranscript: vi.fn(async () => true),
      runWithIdentityEpoch: vi.fn(async (_id: string, _epoch: string, fn: () => void) => fn()),
      loadContext: vi.fn(async () => ({
        call: {
          id: "call",
          propertyId: "property",
          orgId: "org",
          status: "in_progress",
          startedAt: new Date(),
          lookupEvidence: null,
          handoffReason: null,
          handoffData: null,
          sessionConfigSnapshot: null,
          historyBoundary: '{"version":1,"kind":"fresh"}',
        },
        property: {},
        resident: null,
        unit: null,
        openWorkOrders: [],
        recognition: { tier: "anonymous" },
      })),
      listTurns: vi.fn(async () => []),
      findById: vi.fn(async () => null),
    };
    const session = new RetellSession({
      callId: "call",
      providerCallId: "provider",
      identityEpoch: "epoch",
      socket: { send, close: vi.fn() },
      store: store as unknown as CallStore,
      factory: { create } as unknown as VoiceAgentFactory,
      log: pino({ level: "info" }, { write: (line: string) => logs.push(JSON.parse(line)) }),
    });
    session.receive(JSON.stringify({ interaction_type: interaction, response_id: 1, transcript }));
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    await session.drain();
    return {
      text: respond.mock.calls[0]?.[0],
      logs,
      spoken: send.mock.calls
        .map(([message]) => (message.response_id === 1 ? message.content : ""))
        .join(""),
      context: create.mock.calls[0]?.[0],
    };
  }

  const timed = (role: "agent" | "user", content: string, start: number) => ({
    role,
    content,
    words: content
      .trim()
      .split(" ")
      .map((word, index) => ({
        word,
        start: start + index * 0.3,
        end: start + index * 0.3 + 0.25,
      })),
  });
  const STAGING_SORRY_LISTED_BEFORE_INTERRUPTED_TURN = [
    timed("agent", "Thanks for calling. How can I help?", 0.9),
    timed(
      "user",
      "Yes. My name is Robert. I live in unit 101, and I need to report something. ",
      5.9,
    ),
    timed(
      "agent",
      "Sure, one moment. Let me check on that. Thanks, Robert. What would you like to report?",
      14.1,
    ),
    timed("user", "Bedroom light is out. ", 21.8),
    timed("agent", "One moment. ", 26.4),
  ];

  it("goes on with the reply, without apology, when the caller's words over a hold phrase stop short", async () => {
    const { text, logs } = await callerText([
      ...STAGING_SORRY_LISTED_BEFORE_INTERRUPTED_TURN,
      timed("user", "Is that ", 27.1),
    ]);
    expect(text).toBe(overFiller('"Is that"'));
    expect(logs.find((line) => line.msg === "turn context ready")).toMatchObject({
      strayTurn: "filler_cut_off",
    });
  });

  it("orders turns by time, so a sorry listed before the cut-off agent turn is not an answer", async () => {
    const { text, logs } = await callerText([
      ...STAGING_SORRY_LISTED_BEFORE_INTERRUPTED_TURN,
      timed("user", "Sorry. ", 31.65),
      timed("agent", "Sorry, I'm ", 31.2),
    ]);
    expect(text).toBe(cutBy('"Sorry."'));
    expect(logs.find((line) => line.msg === "turn context ready")).toMatchObject({
      strayTurn: "cut_off",
    });
  });

  it("orders turns by time when parsing a Retell frame and keeps untimed order", () => {
    const parsed = parseRetellRequest(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 6,
        transcript: [
          ...STAGING_SORRY_LISTED_BEFORE_INTERRUPTED_TURN,
          timed("user", "Sorry. ", 31.65),
          timed("agent", "Sorry, I'm ", 31.2),
        ],
      }),
    );
    expect(parsed && "transcript" in parsed ? parsed.transcript.slice(-3) : null).toEqual([
      { role: "agent", content: "One moment. " },
      { role: "agent", content: "Sorry, I'm " },
      { role: "user", content: "Sorry. " },
    ]);
    const later = parseRetellRequest(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 7,
        transcript: [
          ...STAGING_SORRY_LISTED_BEFORE_INTERRUPTED_TURN,
          timed("user", "Sorry. ", 31.65),
          timed("agent", "Sorry, I'm ", 31.2),
          { role: "agent", content: "Is it just the bedroom light?" },
          { role: "user", content: "It's the kitchen too." },
        ],
      }),
    );
    expect(later && "transcript" in later ? later.transcript.slice(-4) : null).toEqual([
      { role: "agent", content: "Sorry, I'm " },
      { role: "user", content: "Sorry. " },
      { role: "agent", content: "Is it just the bedroom light?" },
      { role: "user", content: "It's the kitchen too." },
    ]);
    const untimed = [...OPENING, CUT_QUESTION, NOISE];
    const plain = parseRetellRequest(
      JSON.stringify({ interaction_type: "update_only", transcript: untimed }),
    );
    expect(plain && "transcript" in plain ? plain.transcript : null).toEqual(untimed);
  });

  it("does not start a second hold phrase after one was cut off", async () => {
    const { spoken } = await callerText(
      [...OPENING, { role: "agent", content: "Sure, one " }, { role: "user", content: "Sure." }],
      "response_required",
      [
        { type: "tool_start", names: ["lookup_resident"], emergencyWorkflow: false },
        { type: "text", delta: "Thanks, Robert. What would you like to report?" },
      ],
    );
    expect(spoken).toBe("Thanks, Robert. What would you like to report?");
  });

  it("says no hold phrase before a tool on an ordinary turn", async () => {
    const { spoken } = await callerText(
      [...OPENING, FULL_QUESTION, { role: "user", content: "It is pooling on the floor." }],
      "response_required",
      [
        { type: "tool_start", names: ["lookup_resident"], emergencyWorkflow: false },
        { type: "text", delta: "Thanks." },
      ],
    );
    expect(spoken).toBe("Thanks.");
  });

  it("sends the model a re-ask, not the noise, when noise cut the agent off mid-question", async () => {
    const { text, logs } = await callerText([...OPENING, CUT_QUESTION, NOISE]);
    expect(text).toBe(CUT_BY_NOISE);
    expect(logs.find((line) => line.msg === "turn context ready")).toMatchObject({
      strayTurn: "cut_off",
    });
  });

  it("sends a bare okay that cut the agent off as a re-ask", async () => {
    expect(
      (await callerText([...OPENING, CUT_QUESTION, { role: "user", content: "Okay." }])).text,
    ).toBe(CUT_BY_OKAY);
  });

  it("sends a bare okay after a finished question unchanged", async () => {
    const { text, logs } = await callerText([
      ...OPENING,
      FULL_QUESTION,
      { role: "user", content: "Okay." },
    ]);
    expect(text).toBe("Okay.");
    expect(logs.find((line) => line.msg === "turn context ready")).not.toHaveProperty("strayTurn");
  });

  it("sends a neutral re-ask for unintelligible audio after a finished question", async () => {
    expect((await callerText([...OPENING, FULL_QUESTION, NOISE])).text).toBe(UNCLEAR);
  });

  it("keeps the reminder text when the caller is quiet after a cut-off", async () => {
    expect((await callerText([...OPENING, CUT_QUESTION, NOISE], "reminder_required")).text).toBe(
      "[The caller has gone quiet. Check in briefly; do not repeat completed actions.]",
    );
  });
});
