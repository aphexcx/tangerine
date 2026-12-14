import type Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import pino from "pino";
import { expect, vi } from "vitest";
import type { CallContext } from "../../src/agent/types.js";
import { ClaudeVoiceAgentFactory } from "../../src/agent/voice-agent.js";
import type { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import type { Db } from "../../src/db/client.js";
import { calls, callTurns, properties, residents, units, workOrders } from "../../src/db/schema.js";
import { LINE_TEMPLATES } from "../../src/lines/config.js";
import { RetellSession } from "../../src/retell/session.js";
import { seedOrg } from "../integration/db.js";

export type Step =
  | { text: string }
  | { tool: string; input: Record<string, unknown> }
  | { tools: { tool: string; input: Record<string, unknown> }[] };

export type ScriptedRequest = {
  system: { type: string; text: string; cache_control?: unknown }[];
  messages: Anthropic.MessageParam[];
};

export function scripted(steps: readonly Step[]) {
  const requests: ScriptedRequest[] = [];
  let index = 0;
  const anthropic = {
    messages: {
      stream(params: ScriptedRequest) {
        requests.push(structuredClone(params));
        const at = index++;
        const step = steps[at] ?? { text: "Okay." };
        const uses =
          "tools" in step
            ? step.tools
            : "tool" in step
              ? [{ tool: step.tool, input: step.input }]
              : [];
        return {
          async *[Symbol.asyncIterator]() {
            if ("text" in step)
              yield { type: "content_block_delta", delta: { type: "text_delta", text: step.text } };
          },
          async finalMessage() {
            return {
              id: `msg-${at}`,
              type: "message",
              role: "assistant",
              model: "test",
              stop_reason: uses.length ? "tool_use" : "end_turn",
              content: uses.length
                ? uses.map((use, n) => ({
                    type: "tool_use",
                    id: `tool-${at}-${n}`,
                    name: use.tool,
                    input: use.input,
                    caller: { type: "direct" },
                  }))
                : [{ type: "text", text: "text" in step ? step.text : "" }],
              usage: { input_tokens: 0, output_tokens: 0 },
            };
          },
          abort() {},
        };
      },
    },
  } as unknown as Anthropic;
  return { anthropic, requests, used: () => index };
}

export type Kind = "rebuilt" | "long-lived";

export type ScriptedCall = {
  callId: string;
  requests: ScriptedRequest[];
  used: () => number;
  say(text: string): Promise<void>;
  stop(): Promise<void>;
};

async function configuredCall(
  db: Db,
  store: CallStore,
  seeded: readonly { name: string; unit: string }[],
  templateId?: string,
) {
  const { orgId, propertyId } = await seedOrg(db);
  for (const resident of seeded) {
    const [unit] = await db.insert(units).values({ propertyId, label: resident.unit }).returning();
    if (!unit) throw new Error("Missing unit");
    await db.insert(residents).values({ orgId, unitId: unit.id, name: resident.name });
  }
  const call = await store.createRetellInbound({
    orgId,
    propertyId,
    providerCallId: `retell-scripted-${Math.random()}`,
    fromNumber: "+18435550101",
    toNumber: "+18435550102",
    startedAt: new Date(),
  });
  const [row] = await db.select().from(calls).where(eq(calls.id, call.id));
  if (!row?.sessionConfigSnapshot) throw new Error("Missing snapshot");
  const configured = JSON.parse(row.sessionConfigSnapshot) as {
    revision: Record<string, unknown>;
  };
  const template = LINE_TEMPLATES.find((item) => item.id === templateId);
  await db
    .update(calls)
    .set({
      sessionConfigSnapshot: JSON.stringify({
        ...configured,
        kind: "configured",
        ...(template
          ? {
              revision: {
                ...configured.revision,
                template: { id: template.id, version: template.version },
                workflows: template.workflows,
              },
            }
          : {}),
      }),
    })
    .where(eq(calls.id, call.id));
  const epoch = await store.ensureIdentityEpoch(call.id);
  return { orgId, propertyId, callId: call.id, epoch };
}

const GREETING = "Thanks for calling. How can I help?";

export async function scriptedCall(
  kind: Kind,
  db: Db,
  store: CallStore,
  steps: readonly Step[],
  seeded: readonly { name: string; unit: string }[] = [],
  templateId?: string,
): Promise<ScriptedCall> {
  const { orgId, propertyId, callId, epoch } = await configuredCall(db, store, seeded, templateId);
  const { anthropic, requests, used } = scripted(steps);
  const factory = new ClaudeVoiceAgentFactory({ anthropic, db, callStore: store, model: "test" });
  if (kind === "rebuilt") {
    const frames: Record<string, unknown>[] = [];
    const session = new RetellSession({
      callId,
      configured: true,
      identityEpoch: epoch,
      providerCallId: "retell-scripted",
      store,
      log: pino({ level: "silent" }),
      openingRouter: false,
      socket: {
        send(frame) {
          frames.push(frame);
        },
        close() {},
      },
      factory,
    });
    const transcript: { role: "user" | "agent"; content: string }[] = [
      { role: "agent", content: GREETING },
    ];
    let responseId = 0;
    return {
      callId,
      requests,
      used,
      async say(text) {
        const id = ++responseId;
        transcript.push({ role: "user", content: text });
        session.receive(
          JSON.stringify({
            interaction_type: "response_required",
            response_id: id,
            transcript: [...transcript],
          }),
        );
        await vi.waitFor(() =>
          expect(
            frames.some((frame) => frame.response_id === id && frame.content_complete === true),
          ).toBe(true),
        );
        const reply = frames
          .filter((frame) => frame.response_id === id && typeof frame.content === "string")
          .map((frame) => frame.content)
          .join("")
          .trim();
        transcript.push({ role: "agent", content: reply || "Okay." });
      },
      async stop() {
        session.stop({ reason: "shutdown" });
        await session.drain();
      },
    };
  }
  const property = await db.query.properties.findFirst({ where: eq(properties.id, propertyId) });
  if (!property) throw new Error("Missing property");
  const ctx: CallContext = {
    callId,
    orgId,
    property,
    identityEpoch: epoch,
    workflowSelectionEnabled: true,
    channel: "voice",
    profile: profileFor("voice"),
    resident: null,
    unit: null,
    openWorkOrders: [],
    recognition: { tier: "anonymous", reason: "disabled" },
    callerVerified: false,
    priorTurns: [],
    fromNumber: "+18435550101",
    startedAt: new Date(),
  };
  const agent = factory.create(ctx, pino({ level: "silent" }));
  const answer = async (text: string): Promise<void> => {
    let reset = false;
    for await (const event of agent.respond(text, { signal: new AbortController().signal })) {
      if (event.type === "tool")
        await store.appendTurn(callId, {
          role: "tool",
          content: typeof event.output === "string" ? event.output : JSON.stringify(event.output),
          toolName: event.name,
          toolInput: event.input,
          toolOutput: { output: event.output, isError: event.isError },
        });
      if (event.type === "identity_reset" && event.workflow) reset = true;
    }
    if (reset) await answer("[Continue with what the caller asked.]");
  };
  return {
    callId,
    requests,
    used,
    async say(text) {
      await store.appendTurn(callId, { role: "caller", content: text });
      await answer(text);
    },
    async stop() {},
  };
}

export async function recordsOf(db: Db, callId: string) {
  const turns = await db.select().from(callTurns).where(eq(callTurns.callId, callId));
  const orders = await db.select().from(workOrders).where(eq(workOrders.callId, callId));
  const [call] = await db.select().from(calls).where(eq(calls.id, callId));
  const stated = (description: string, field: "name" | "unit") =>
    new RegExp(`Unverified caller-stated ${field}: ([^\\n(]+?)(?: \\(|\\n|$)`).exec(
      description,
    )?.[1] ?? null;
  return {
    lookups: turns
      .filter((turn) => turn.toolName === "lookup_resident")
      .map((turn) => turn.toolInput),
    selections: turns
      .filter((turn) => turn.toolName === "select_workflow")
      .map((turn) => turn.toolOutput),
    orders: orders.map((order) => ({
      priority: order.priority,
      name: stated(order.description, "name"),
      unit: stated(order.description, "unit"),
      unverified: order.description.includes("Identity unverified."),
      residentId: order.residentId,
    })),
    residentId: call?.residentId ?? null,
  };
}
