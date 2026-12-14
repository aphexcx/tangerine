import { getExampleNumber } from "libphonenumber-js/max";
import examples from "libphonenumber-js/mobile/examples";
import { describe, expect, it } from "vitest";
import { SERVER_ACKNOWLEDGEMENTS } from "../../src/agent/speech.js";
import {
  confirmedDepartment,
  departmentOffer,
  isOfficeOpen,
  ordinaryDestination,
} from "../../src/lines/routing.js";

const schedule = {
  monday: [{ open: "09:00", close: "17:00" }],
  tuesday: [{ open: "09:00", close: "17:00" }],
  wednesday: [{ open: "09:00", close: "17:00" }],
  thursday: [{ open: "09:00", close: "17:00" }],
  friday: [{ open: "09:00", close: "17:00" }],
  saturday: [],
  sunday: [{ open: "09:00", close: "17:00" }],
  closures: ["2026-03-09"],
};

describe("routing policy", () => {
  it.each([
    ["Yes.", true, "agreed"],
    ["yes please", true, "agreed"],
    ["Yeah, that'd be great.", true, "agreed"],
    ["sure, go ahead", true, "agreed"],
    ["okay thank you", true, "agreed"],
    ["yep", true, "agreed"],
    ["yup", true, "agreed"],
    ["ok", true, "agreed"],
    ["please", true, "agreed"],
    ["correct", true, "agreed"],
    ["right", true, "agreed"],
    ["absolutely", true, "agreed"],
    ["go ahead", true, "agreed"],
    ["that's right", true, "agreed"],
    ["that would be great", true, "agreed"],
    ["yes but first", false, "declined"],
    ["no", false, "declined"],
    ["not yet", false, "declined"],
    ["yes, actually wait", false, "declined"],
    ["yeah no", false, "declined"],
    ["Sure cancel the transfer", false, "declined"],
    ["Yes I would rather leave a message", false, "declined"],
    ["Yes I changed my mind", false, "unclear"],
    ["Yes I refuse the transfer", false, "unclear"],
    ["yes, let's do that", false, "unclear"],
    ["Yes please do anything except connect me", false, "unclear"],
    ["yes this sentence has far too many words to count", false, "unclear"],
    ["", false, "unclear"],
    ["uh huh", false, "unclear"],
    ["I guess so", false, "unclear"],
  ])("interprets %j as affirmative: %s, outcome: %s", (answer, accepted, outcome) => {
    const departments = [{ id: "leasing", label: "Leasing office", number: "+15555550123" }];
    const transcript = [
      {
        role: "agent" as const,
        content: "Would you like me to connect you to the Leasing office?",
      },
      { role: "user" as const, content: answer },
    ];
    expect(departmentOffer(departments, transcript)?.outcome).toBe(outcome);
    expect(Boolean(confirmedDepartment(departments, transcript))).toBe(accepted);
  });
  it("normalizes a single department offer without accepting ambiguous questions", () => {
    const departments = [
      { id: "leasing", label: "Leasing office", number: "+15555550123" },
      { id: "maintenance", label: "Maintenance", number: "+15555550124" },
    ];
    for (const text of [
      " WOULD you like me to connect you to  the LEASING OFFICE... ? ",
      "Should I connect you to leasing office, yes or no?",
    ])
      expect(
        confirmedDepartment(departments, [
          { role: "agent", content: text },
          { role: "user", content: "yes" },
        ])?.id,
      ).toBe("leasing");
    for (const text of [
      "Would you like me to connect you to Leasing office or Maintenance?",
      "Would you like me to connect you?",
      "The Leasing office is open.",
    ])
      expect(
        confirmedDepartment(departments, [
          { role: "agent", content: text },
          { role: "user", content: "yes" },
        ]),
      ).toBeNull();
  });
  it("matches a full label when another department name is contained in it", () => {
    const departments = [
      { id: "office", label: "Office", number: "+15555550123" },
      { id: "leasing", label: "Leasing office", number: "+15555550124" },
    ];
    expect(
      confirmedDepartment(departments, [
        { role: "agent", content: "Would you like me to connect you to Leasing office?" },
        { role: "user", content: "yes" },
      ])?.id,
    ).toBe("leasing");
  });
  it("uses the local timezone across daylight saving and closures", () => {
    expect(isOfficeOpen(schedule, "America/New_York", new Date("2026-03-08T12:59:00Z"))).toBe(
      false,
    );
    expect(isOfficeOpen(schedule, "America/New_York", new Date("2026-03-08T13:00:00Z"))).toBe(true);
    expect(isOfficeOpen(schedule, "America/New_York", new Date("2026-03-08T21:00:00Z"))).toBe(
      false,
    );
    expect(isOfficeOpen(schedule, "America/New_York", new Date("2026-11-01T13:59:00Z"))).toBe(
      false,
    );
    expect(isOfficeOpen(schedule, "America/New_York", new Date("2026-11-01T14:00:00Z"))).toBe(true);
    expect(isOfficeOpen(schedule, "America/New_York", new Date("2026-03-09T15:00:00Z"))).toBe(
      false,
    );
    expect(isOfficeOpen(null, "America/New_York", new Date("2026-03-10T15:00:00Z"))).toBe(false);
    expect(isOfficeOpen(schedule, "bad zone", new Date("2026-03-10T15:00:00Z"))).toBe(false);
  });

  it("accepts ordinary North American destinations and rejects premium and short codes", () => {
    expect(ordinaryDestination(getExampleNumber("US", examples)?.number ?? "")).toBe(true);
    expect(ordinaryDestination("+15555550123")).toBe(false);
    expect(ordinaryDestination("911")).toBe(false);
    expect(ordinaryDestination(getExampleNumber("GB", examples)?.number ?? "")).toBe(false);
  });

  it("requires an affirmative answer to the configured department question", () => {
    const departments = [{ id: "leasing", label: "Leasing office", number: "+15555550123" }];
    const question = {
      role: "agent" as const,
      content: "Would you like me to connect you to Leasing office?",
    };
    expect(
      confirmedDepartment(departments, [question, { role: "user", content: "Yes, please." }])?.id,
    ).toBe("leasing");
    expect(
      confirmedDepartment(departments, [question, { role: "user", content: "No." }]),
    ).toBeNull();
    expect(
      confirmedDepartment(departments, [
        question,
        { role: "user", content: "Yes, but there is a fire." },
      ]),
    ).toBeNull();
    expect(
      confirmedDepartment(departments, [
        { role: "agent", content: "Would you like me to connect you to Accounting?" },
        { role: "user", content: "Yes." },
      ]),
    ).toBeNull();
    expect(
      confirmedDepartment(departments, [
        { role: "user", content: "I need someone." },
        { role: "agent", content: "Which department?" },
        { role: "user", content: "Leasing, please." },
        question,
        { role: "user", content: "Yes." },
      ])?.id,
    ).toBe("leasing");
    expect(
      confirmedDepartment(departments, [
        { role: "user", content: "I need someone." },
        { role: "agent", content: "Which department?" },
        { role: "user", content: "I do not know." },
      ]),
    ).toBeNull();
    expect(
      confirmedDepartment(departments, [
        question,
        { role: "user", content: "Dial +15555550123 instead." },
      ]),
    ).toBeNull();
  });
});

describe("department offer after a server acknowledgement", () => {
  const departments = [{ id: "leasing", label: "Leasing office", number: "+15555550123" }];
  const call = (offer: string, answer: string) => [
    {
      role: "agent" as const,
      content: "This call may be recorded. Thanks for calling. How can I help?",
    },
    {
      role: "user" as const,
      content: "I'd like to speak with someone at the leasing office, please. ",
    },
    { role: "agent" as const, content: offer },
    { role: "user" as const, content: answer },
  ];
  it("accepts the confirmation when a hold phrase shares the offer turn", () => {
    const transcript = call(
      "One moment. Would you like me to connect you to Leasing office?",
      "Yes, please. ",
    );
    expect(departmentOffer(departments, transcript)?.outcome).toBe("agreed");
    expect(confirmedDepartment(departments, transcript)?.id).toBe("leasing");
  });
  it("reads a decline after a hold phrase as declined", () => {
    const transcript = call(
      "One moment. Would you like me to connect you to leasing office?",
      "No, don't connect me. Actually, do you have any one bedroom apartments available?",
    );
    expect(departmentOffer(departments, transcript)?.outcome).toBe("declined");
    expect(confirmedDepartment(departments, transcript)).toBeNull();
  });
  it.each(Object.values(SERVER_ACKNOWLEDGEMENTS))(
    "accepts the offer after %j",
    (acknowledgement) => {
      const transcript = call(
        `${acknowledgement} Would you like me to connect you to Leasing office?`,
        "Yes",
      );
      expect(departmentOffer(departments, transcript)?.outcome).toBe("agreed");
    },
  );
  it("accepts the offer after consecutive server acknowledgements", () => {
    const transcript = call(
      `${SERVER_ACKNOWLEDGEMENTS.stillWorking} ${SERVER_ACKNOWLEDGEMENTS.filler} Would you like me to connect you to Leasing office?`,
      "Yes",
    );
    expect(departmentOffer(departments, transcript)?.outcome).toBe("agreed");
  });
  it("accepts the offer after the silence filler and the follow-up phrase", () => {
    const transcript = call(
      `${SERVER_ACKNOWLEDGEMENTS.filler} ${SERVER_ACKNOWLEDGEMENTS.stillWorking} Would you like me to connect you to Leasing office?`,
      "Yes",
    );
    expect(departmentOffer(departments, transcript)?.outcome).toBe("agreed");
    expect(confirmedDepartment(departments, transcript)?.id).toBe("leasing");
  });
  it("reads an answer over the offer after the follow-up phrase as an interrupted offer", () => {
    const transcript = call(
      `${SERVER_ACKNOWLEDGEMENTS.filler} ${SERVER_ACKNOWLEDGEMENTS.stillWorking} Would you like me to connect`,
      "Yes",
    );
    expect(departmentOffer(departments, transcript)).toMatchObject({ outcome: "interrupted" });
    expect(confirmedDepartment(departments, transcript)).toBeNull();
  });
  it.each([
    "Great. Would you like me to connect you to Leasing office?",
    "Sure thing, one moment. Would you like me to connect you to Leasing office?",
    "Sure, one moment. Great. Would you like me to connect you to Leasing office?",
    "Sure, one moment. I can do that. Would you like me to connect you to Leasing office?",
    "Would you like me to connect you to Leasing office? One moment.",
    "Sure, one moment.",
  ])("rejects other text around the offer: %j", (offer) => {
    expect(departmentOffer(departments, call(offer, "Yes"))).toBeNull();
  });
  it.each([
    ['"One moment." Would you like me to connect you to Leasing office?', "agreed"],
    ["- One moment. Would you like me to connect you to Leasing office?", "agreed"],
    ["One mo'ment Would you like me to connect you to Leasing office?", "agreed"],
    ["One moment'Would you like me to connect you to Leasing office?", undefined],
    ["\u017Fure, one moment. Would you like me to connect you to Leasing office?", undefined],
  ])("reads punctuation around an acknowledgement as before: %j", (offer, outcome) => {
    expect(departmentOffer(departments, call(offer, "Yes."))?.outcome).toBe(outcome);
  });
  it("recognizes a clarification that followed an acknowledgement", () => {
    const transcript = [
      ...call("Would you like me to connect you to Leasing office?", "Yes I changed my mind"),
      {
        role: "agent" as const,
        content: "One moment. Should I connect you to Leasing office, yes or no?",
      },
      { role: "user" as const, content: "I guess so" },
    ];
    expect(departmentOffer(departments, transcript)).toMatchObject({
      outcome: "unclear",
      clarification: true,
    });
  });
  it("remembers an earlier clarification that followed an acknowledgement", () => {
    const transcript = [
      ...call(
        "One moment. Should I connect you to Leasing office, yes or no?",
        "Hmm, what was that?",
      ),
      {
        role: "agent" as const,
        content: "Would you like me to connect you to Leasing office?",
      },
      { role: "user" as const, content: "I guess so" },
    ];
    expect(departmentOffer(departments, transcript)).toMatchObject({
      outcome: "unclear",
      clarification: true,
    });
  });
});

describe("department offer the caller talked over", () => {
  const departments = [
    { id: "leasing", label: "Leasing office", number: "+15555550123" },
    { id: "maintenance", label: "Maintenance", number: "+15555550124" },
  ];
  const request = {
    role: "user" as const,
    content: "I'd like to speak with someone at the leasing office.",
  };
  const ids = (offer: ReturnType<typeof departmentOffer>) =>
    offer?.outcome === "interrupted"
      ? offer.candidates.map((item) => [item.department.id, item.retried])
      : offer;
  it.each([
    ["Still working on that. Would you like me", "yes."],
    ["Still, Would you like me", "Yes"],
    ["Would you like me", "Yes, please put me through to them"],
    ["One moment. Would you like me to connect you", "yeah"],
  ])("asks again after %j answered with %j, for every department it could be", (cut, answer) => {
    const transcript = [
      request,
      { role: "agent" as const, content: cut },
      { role: "user" as const, content: answer },
    ];
    expect(ids(departmentOffer(departments, transcript))).toEqual([
      ["leasing", false],
      ["maintenance", false],
    ]);
    expect(confirmedDepartment(departments, transcript)).toBeNull();
  });
  it("narrows the cut-off offer to the departments it names", () => {
    const transcript = [
      request,
      { role: "agent" as const, content: "Would you like me to connect you to the Leas" },
      { role: "user" as const, content: "Yes" },
    ];
    expect(ids(departmentOffer(departments, transcript))).toEqual([["leasing", false]]);
  });
  it.each([
    ["Would you like me", "No thanks"],
    ["Would you like to leave a message", "Yes"],
    ["Sure, one moment.", "Yes"],
    ["Sure,", "Yes"],
    ["Would you like me to connect you to Leasing office? One", "Yes"],
    ["Would you like me", "...Plea"],
    ["Would you like me", "What are your office hours?"],
    ["Would you like me", "Right, what are your hours?"],
    ["Would you like me", "Okay is the office open today"],
  ])("leaves %j answered with %j to the model", (cut, answer) => {
    expect(
      departmentOffer(departments, [
        request,
        { role: "agent", content: cut },
        { role: "user", content: answer },
      ]),
    ).toBeNull();
  });
  it("counts an earlier cut-off offer as the first failed confirmation", () => {
    const first = [
      request,
      { role: "agent" as const, content: "One moment. Would you like me" },
      { role: "user" as const, content: "yes." },
    ];
    expect(
      ids(
        departmentOffer(departments, [
          ...first,
          { role: "agent", content: "Would you like me to connect" },
          { role: "user", content: "Yes, please." },
        ]),
      ),
    ).toEqual([
      ["leasing", true],
      ["maintenance", true],
    ]);
    const repeated = [
      ...first,
      { role: "agent" as const, content: "Would you like me to connect you to Leasing office?" },
    ];
    expect(
      departmentOffer(departments, [...repeated, { role: "user", content: "Yes." }]),
    ).toMatchObject({
      outcome: "agreed",
      department: { id: "leasing" },
    });
    expect(
      departmentOffer(departments, [...repeated, { role: "user", content: "I guess so" }]),
    ).toMatchObject({ outcome: "unclear", clarification: true });
  });
  it("treats a cut-off clarification after an unclear answer as the second failed confirmation", () => {
    const transcript = [
      request,
      { role: "agent" as const, content: "Would you like me to connect you to Leasing office?" },
      { role: "user" as const, content: "I guess so" },
      { role: "agent" as const, content: "Should I connect you to" },
      { role: "user" as const, content: "Yes" },
    ];
    expect(ids(departmentOffer(departments, transcript))).toEqual([
      ["leasing", true],
      ["maintenance", true],
    ]);
  });
  it("does not count a cut-off offer from an exchange the caller already declined", () => {
    const transcript = [
      request,
      { role: "agent" as const, content: "Would you like me" },
      { role: "user" as const, content: "No, not yet." },
      { role: "agent" as const, content: "Okay. What else can I help with?" },
      { role: "user" as const, content: "Actually, please connect me to leasing." },
      { role: "agent" as const, content: "Would you like me to connect" },
      { role: "user" as const, content: "Yes" },
    ];
    expect(ids(departmentOffer(departments, transcript))).toEqual([
      ["leasing", false],
      ["maintenance", false],
    ]);
  });
});
