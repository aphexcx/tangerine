import { createHmac } from "node:crypto";

export type Utterance = { role: "agent" | "user"; content: string };

export type CallerTarget = {
  coreUrl: string;
  fakesUrl: string;
  controlToken: string;
  socketSecret: string;
  webhookKey: string;
  now: () => number;
};

export type CallPlan = {
  callId: string;
  agentId: string;
  from: string;
  to: string;
  lines: string[];
  terminalWebhooks: "delivered" | "lost";
  heldModelReply?: HeldModelReply;
  cutOffs?: readonly number[];
  holdCuts?: readonly number[];
  lateCallers?: readonly number[];
};

export type HeldModelReply = { fixtureKey: string; responseId: number; releaseOnPrefix: string };

export type AgentTurn = {
  responseId: number;
  content: string;
  endCall: boolean;
  transferNumber: string | null;
  showTransfereeAsCaller?: boolean;
  transferFrameCount?: number;
  transferFrameComplete?: boolean;
};

export type AgentUpdate = { agentConfig: Record<string, unknown>; responsesBefore: number };

export type CallResult = {
  transcript: Utterance[];
  turns: AgentTurn[];
  agentUpdates: AgentUpdate[];
  linesSpoken: number;
  disconnection: "agent_hangup" | "call_transfer" | "user_hangup";
  transferNumber: string | null;
};

const TURN_TIMEOUT_MS = 20_000;

const timedWords = (content: string, start: number) =>
  content
    .trim()
    .split(/\s+/)
    .map((word, index) => ({ word, start: start + index * 0.3, end: start + index * 0.3 + 0.25 }));

function listInterruptingCallersFirstWithLaterWordTimes(
  transcript: readonly Utterance[],
  late: ReadonlySet<number>,
) {
  const wire: (Utterance & { words?: ReturnType<typeof timedWords> })[] = transcript.map((u) => ({
    ...u,
  }));
  for (const at of late) {
    const agent = wire[at - 1];
    const caller = wire[at];
    if (!agent || !caller) continue;
    wire[at - 1] = { ...caller, words: timedWords(caller.content, at * 10 + 0.5) };
    wire[at] = { ...agent, words: timedWords(agent.content, at * 10) };
  }
  return wire;
}

export async function signWebhook(key: string, body: string, timestamp: number): Promise<string> {
  const digest = createHmac("sha256", key).update(body).update(String(timestamp)).digest("hex");
  return `v=${timestamp},d=${digest}`;
}

async function postWebhook(
  target: CallerTarget,
  event: string,
  call: Record<string, unknown>,
): Promise<number> {
  const body = JSON.stringify({ event, call });
  const response = await fetch(`${target.coreUrl}/retell/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-retell-signature": await signWebhook(target.webhookKey, body, target.now()),
    },
    body,
  });
  await response.body?.cancel();
  return response.status;
}

async function putCall(target: CallerTarget, call: Record<string, unknown>): Promise<void> {
  const response = await fetch(`${target.fakesUrl}/__verify/calls/${String(call.call_id)}`, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-verify-token": target.controlToken },
    body: JSON.stringify(call),
  });
  if (response.status !== 204) throw new Error("fakes refused the call record");
}

async function modelIdle(target: CallerTarget): Promise<boolean> {
  const response = await fetch(`${target.fakesUrl}/__verify/state`, {
    headers: { "x-verify-token": target.controlToken },
  });
  const state = (await response.json()) as { inflight: number };
  return state.inflight === 0;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function placeCall(target: CallerTarget, plan: CallPlan): Promise<CallResult> {
  const hold = plan.heldModelReply;
  const holdUrl = hold ? `${target.fakesUrl}/__verify/held-model-reply/${hold.fixtureKey}` : null;
  const signalHold = async (method: "POST" | "PUT") => {
    if (!holdUrl) return;
    const response = await fetch(holdUrl, {
      method,
      headers: { "x-verify-token": target.controlToken },
    });
    if (response.status !== 204)
      throw new Error(`held model reply ${method} answered ${response.status}`);
  };
  if (hold) await signalHold("POST");
  let release: Promise<void> | undefined;
  const startedAt = target.now();
  const base = {
    call_id: plan.callId,
    agent_id: plan.agentId,
    call_type: "phone_call",
    direction: "inbound",
    from_number: plan.from,
    to_number: plan.to,
    start_timestamp: startedAt,
  };
  await putCall(target, { ...base, call_status: "ongoing" });
  const started = await postWebhook(target, "call_started", base);
  if (started !== 204) throw new Error(`call_started answered ${started}`);

  const socketUrl =
    target.coreUrl.replace(/^http/, "ws") +
    "/retell/llm/" +
    target.socketSecret +
    "/" +
    plan.callId;
  const ws = new WebSocket(socketUrl);
  const responses = new Map<number, AgentTurn & { complete: boolean }>();
  let closed = false;
  let failure: Error | null = null;
  const agentUpdates: AgentUpdate[] = [];
  ws.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
    if (frame.response_type === "update_agent") {
      agentUpdates.push({
        agentConfig: frame.agent_config as Record<string, unknown>,
        responsesBefore: responses.size,
      });
      return;
    }
    if (frame.response_type !== "response") return;
    const id = Number(frame.response_id);
    const turn = responses.get(id) ?? {
      responseId: id,
      content: "",
      endCall: false,
      transferNumber: null,
      complete: false,
    };
    turn.content += String(frame.content ?? "");
    if (hold && !release && id === hold.responseId && !turn.complete) {
      if (frame.content_complete === true) {
        failure = new Error(`response ${id} ended before the required prefix`);
      } else if (
        frame.content_complete === false &&
        frame.content === hold.releaseOnPrefix &&
        turn.content === hold.releaseOnPrefix
      ) {
        release = signalHold("PUT").catch((err: unknown) => {
          failure = err instanceof Error ? err : new Error(String(err));
        });
      }
    }
    if (frame.end_call === true) turn.endCall = true;
    if (typeof frame.transfer_number === "string") {
      turn.transferNumber = frame.transfer_number;
      turn.transferFrameCount = (turn.transferFrameCount ?? 0) + 1;
      turn.transferFrameComplete = frame.content_complete === true;
      if (typeof frame.show_transferee_as_caller === "boolean")
        turn.showTransfereeAsCaller = frame.show_transferee_as_caller;
    }
    if (frame.content_complete === true) turn.complete = true;
    responses.set(id, turn);
  });
  ws.addEventListener("close", () => {
    closed = true;
  });
  ws.addEventListener("error", () => {
    failure = new Error("socket error");
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("socket refused")), { once: true });
  });
  const ping = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN)
      ws.send(JSON.stringify({ interaction_type: "ping_pong", timestamp: target.now() }));
  }, 1000);

  const settle = async (id: number): Promise<AgentTurn> => {
    const deadline = Date.now() + TURN_TIMEOUT_MS;
    let idleChecks = 0;
    while (Date.now() < deadline) {
      if (failure) throw failure;
      const turn = responses.get(id);
      if (turn?.complete && (await modelIdle(target))) {
        idleChecks += 1;
        if (idleChecks >= 3) return turn;
      } else idleChecks = 0;
      if (closed && !turn?.complete)
        throw new Error(`socket closed before response ${id} completed`);
      await pause(50);
    }
    throw new Error(`response ${id} did not complete in ${TURN_TIMEOUT_MS} ms`);
  };

  const transcript: Utterance[] = [];
  const late = new Set<number>();
  const turns: AgentTurn[] = [];
  let linesSpoken = 0;
  let disconnection: CallResult["disconnection"] = "user_hangup";
  let transferNumber: string | null = null;
  try {
    let turn = await settle(0);
    for (let index = 0; ; index++) {
      turns.push({
        responseId: turn.responseId,
        content: turn.content,
        endCall: turn.endCall,
        transferNumber: turn.transferNumber,
        ...(turn.transferFrameCount !== undefined && {
          transferFrameCount: turn.transferFrameCount,
          transferFrameComplete: turn.transferFrameComplete,
        }),
        ...(turn.showTransfereeAsCaller !== undefined && {
          showTransfereeAsCaller: turn.showTransfereeAsCaller,
        }),
      });
      if (turn.content.trim()) transcript.push({ role: "agent", content: turn.content.trim() });
      if (turn.transferNumber) {
        disconnection = "call_transfer";
        transferNumber = turn.transferNumber;
        break;
      }
      if (turn.endCall) {
        disconnection = "agent_hangup";
        break;
      }
      const line = plan.lines[index];
      if (line === undefined) break;
      if (plan.holdCuts?.includes(index)) {
        const agent = transcript.at(-1);
        const phrase = agent?.role === "agent" ? agent.content.match(/^[^.?!]+[.?!]/)?.[0] : null;
        if (!agent || !phrase || phrase === agent.content)
          throw new Error(`no agent turn to cut to its hold phrase before line ${index}`);
        agent.content = `${phrase} `;
      }
      if (plan.cutOffs?.includes(index) || plan.lateCallers?.includes(index)) {
        const agent = transcript.at(-1);
        const words = agent?.role === "agent" ? agent.content.split(/\s+/) : [];
        if (!agent || words.length < 2)
          throw new Error(`no agent turn to cut before line ${index}`);
        const kept = words.slice(0, Math.ceil(words.length / 2));
        kept.push((kept.pop() ?? "").replace(/[^\p{L}\p{N}]+$/u, ""));
        agent.content = `${kept.join(" ")} `;
      }
      transcript.push({ role: "user", content: line });
      if (plan.lateCallers?.includes(index)) late.add(transcript.length - 1);
      linesSpoken += 1;
      const wire = listInterruptingCallersFirstWithLaterWordTimes(transcript, late);
      ws.send(
        JSON.stringify({
          interaction_type: "update_only",
          transcript: wire,
          turntaking: "user_turn",
        }),
      );
      ws.send(
        JSON.stringify({
          interaction_type: "response_required",
          response_id: index + 1,
          transcript: wire,
        }),
      );
      turn = await settle(index + 1);
    }
  } finally {
    clearInterval(ping);
    ws.close();
  }
  while (!closed) await pause(20);
  if (hold && !release)
    throw new Error(`response ${hold.responseId} never spoke the required prefix`);
  await release;
  if (failure) throw failure;

  const endedAt = target.now();
  const final = {
    ...base,
    call_status: "ended",
    end_timestamp: endedAt,
    duration_ms: Math.max(0, endedAt - startedAt),
    disconnection_reason: disconnection,
    transcript_object: transcript,
  };
  await putCall(target, final);
  if (plan.terminalWebhooks === "lost")
    return { transcript, turns, agentUpdates, linesSpoken, disconnection, transferNumber };
  for (const event of ["call_ended", "call_analyzed"]) {
    const status = await postWebhook(target, event, final);
    if (status !== 204) throw new Error(`${event} answered ${status}`);
  }
  return { transcript, turns, agentUpdates, linesSpoken, disconnection, transferNumber };
}
