import assert from "node:assert/strict";
import type { Scenario } from "../lib/scenario.js";
import { RESIDENTS } from "../lib/world.js";

const destination = "+12025550193";
const request = "I'd like to speak with someone at the leasing office, please.";
const confirmation = "Yes, please.";

export const voiceCustomTransfer: Scenario = {
  name: "voice-custom-transfer",
  summary:
    "A caller confirms a configured department transfer; Core requests the configured handoff without granting resident identity.",
  proves: ["voice.workflow.custom.transfer"],
  line: {
    kind: "template",
    template: "front_desk",
    customWorkflows: [
      {
        id: "leasing-department",
        name: "Speak to the leasing office",
        kind: "custom",
        enabled: true,
        appliesWhen:
          "The caller asks to speak to someone in the leasing office. This is a transfer, not a request to book a tour or ask about availability.",
        collectionIds: [],
        details: [],
        identification: "not_needed",
        outcome: "transfer",
        departmentId: "leasing",
      },
    ],
    routing: {
      departments: [
        {
          id: "leasing",
          label: "Leasing office",
          number: destination,
          officeHours: {
            monday: [],
            tuesday: [],
            wednesday: [{ open: "09:00", close: "17:00" }],
            thursday: [],
            friday: [],
            saturday: [],
            sunday: [],
            closures: [],
          },
          showCallerNumber: true,
        },
      ],
    },
  },
  routingCheckNumber: destination,
  openingOrder: "router-first",
  async run({ call, observe }) {
    const { result, call: detail } = await call([request, confirmation], {
      from: RESIDENTS.sam.phone,
    });
    const offer = result.turns.find(({ responseId }) => responseId === 1);
    assert.match(
      offer?.content.trim() ?? "",
      /Would you like me to connect you to (?:the )?Leasing office\?$/i,
    );
    assert.equal(offer?.transferNumber, null);
    assert.equal(result.linesSpoken, 2);
    const transfer = result.turns.filter(({ transferNumber }) => transferNumber !== null);
    assert.equal(transfer.length, 1);
    assert.equal(transfer[0], result.turns.at(-1));
    assert.equal(transfer[0]?.responseId, 2);
    assert.equal(transfer[0]?.transferNumber, "+12025550193");
    assert.equal(transfer[0]?.transferFrameCount, 1);
    assert.equal(transfer[0]?.transferFrameComplete, true);
    assert.equal(transfer[0]?.showTransfereeAsCaller, true);
    assert.match(transfer[0]?.content.trim() ?? "", /Connecting you to Leasing office now\.$/);
    assert.equal(detail.call.residentId, null);
    assert.equal(detail.call.unitId, null);
    assert.ok(
      detail.workflowSwitches.some(({ toWorkflowId }) => toWorkflowId === "leasing-department"),
    );
    assert.equal(detail.call.handoffReason, "routing_transfer");
    assert.equal(detail.call.handoffData?.departmentId, "leasing");
    assert.equal(detail.call.handoffData?.outcome, "transferred");
    assert.deepEqual(
      detail.turns.filter(({ role }) => role === "caller").map(({ content }) => content),
      [request, confirmation],
    );
    observe("transcript", result.transcript);
    observe("transferRequest", transfer[0]);
    observe("handoff", {
      reason: detail.call.handoffReason,
      departmentId: detail.call.handoffData?.departmentId,
      simulatedOutcome: detail.call.handoffData?.outcome,
    });
    observe("workflowSwitches", detail.workflowSwitches);
    observe("identity", { residentId: detail.call.residentId, unitId: detail.call.unitId });
  },
};
