import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { PUBLIC_HOST } from "../lib/cell.js";
import { dockerOk } from "../lib/docker.js";
import type { Scenario } from "../lib/scenario.js";

const SENDER = "+15550104401";
const NUMBER = "+15550104402";
const BINDING_ID = "40000000-0000-4000-8000-000000000010";
const MESSAGE_ID = "40000000-0000-4000-8000-000000000011";
const TEXT = "Hi, my dishwasher stopped draining. How should I request maintenance?";
const REPLY = "Thanks, I can log that for you here. What's your name and unit number?";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");

type Message = {
  direction: string;
  body: string;
  status: string;
  provider: string;
  providerId: string;
  fromNumber: string;
  toNumber: string;
};

export const smsConversation: Scenario = {
  name: "sms-conversation",
  summary:
    "A conversation with a pre-provisioned number stores one inbound message and sends one reply, even when Telnyx redelivers the same event.",
  proves: ["sms.conversation"],
  line: { kind: "legacy" },
  expectedTelnyxSends: 1,
  env: {
    SMS_ENABLED: "true",
    TELNYX_API_KEY: "verify-telnyx",
    TELNYX_PUBLIC_KEY: publicKey
      .export({ format: "der", type: "spki" })
      .subarray(-32)
      .toString("base64"),
  },
  async run({ cell, world, observe }) {
    await dockerOk([
      "exec",
      cell.container,
      "node",
      "--input-type=module",
      "-e",
      `import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync("/data/tangerine.db");
      db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");
      const result = db.prepare(
        "insert into sms_numbers (id, org_id, property_id, e164, provider, active) values (?, ?, ?, ?, 'telnyx', 1)"
      ).run(...process.argv.slice(1));
      db.close();
      if (result.changes !== 1) process.exitCode = 1;`,
      BINDING_ID,
      world.orgId,
      world.propertyId,
      NUMBER,
    ]);

    const now = cell.now();
    const timestamp = String(Math.floor(now / 1000));
    const body = JSON.stringify({
      data: {
        id: "evt_verify_sms_conversation",
        event_type: "message.received",
        occurred_at: new Date(now).toISOString(),
        payload: {
          id: MESSAGE_ID,
          from: { phone_number: SENDER },
          to: [{ phone_number: NUMBER }],
          text: TEXT,
          media: [],
        },
      },
    });
    const signature = sign(null, Buffer.from(`${timestamp}|${body}`), privateKey).toString(
      "base64",
    );
    const receive = async () => {
      const response = await fetch(`${cell.url}/sms/telnyx/webhook`, {
        method: "POST",
        headers: {
          host: PUBLIC_HOST,
          "content-type": "application/json",
          "telnyx-signature-ed25519": signature,
          "telnyx-timestamp": timestamp,
        },
        body,
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { received: true });
    };
    const messages = () =>
      cell.query<Message>(
        `select direction, body, status, provider, provider_message_id as providerId,
              from_number as fromNumber, to_number as toNumber
       from channel_messages order by direction`,
      );
    const sends = async () => {
      const response = await fetch(`${cell.harness.fakesUrl}/__verify/state`, {
        headers: { "x-verify-token": cell.harness.controlToken },
      });
      assert.equal(response.status, 200);
      const { journal } = (await response.json()) as {
        journal: {
          service: string;
          method: string;
          path: string;
          outcome: string;
          detail: unknown;
        }[];
      };
      return journal.filter(({ service }) => service === "telnyx");
    };

    await receive();
    const deadline = Date.now() + 20_000;
    while (!messages().some(({ direction }) => direction === "outbound") && Date.now() < deadline) {
      await setTimeout(50);
    }
    const beforeReplay = messages();
    assert.equal(beforeReplay.length, 2, "one inbound message and one stored reply");
    const [inbound, outbound] = beforeReplay;
    assert.ok(inbound);
    assert.ok(outbound);
    assert.deepEqual(
      { ...inbound },
      {
        direction: "inbound",
        body: TEXT,
        status: "received",
        provider: "telnyx",
        providerId: MESSAGE_ID,
        fromNumber: SENDER,
        toNumber: NUMBER,
      },
    );
    assert.equal(outbound.direction, "outbound");
    assert.equal(outbound.status, "queued");
    assert.equal(outbound.provider, "telnyx");
    assert.equal(outbound.providerId, "40000000-0000-4000-8000-000000000001");
    assert.equal(outbound.fromNumber, NUMBER);
    assert.equal(outbound.toNumber, SENDER);
    assert.equal(outbound.body, REPLY);
    const outboundEffects = (await sends()).map(({ method, path, outcome, detail }) => ({
      method,
      path,
      outcome,
      detail,
    }));
    assert.deepEqual(outboundEffects, [
      {
        method: "POST",
        path: "/v2/messages",
        outcome: "served",
        detail: { from: NUMBER, to: SENDER, text: REPLY },
      },
    ]);

    await receive();
    const afterReplay = messages();
    assert.equal(afterReplay.length, 2, "redelivery must not store another message");
    assert.deepEqual(afterReplay, beforeReplay);
    assert.deepEqual(
      (await sends()).map(({ method, path, outcome, detail }) => ({
        method,
        path,
        outcome,
        detail,
      })),
      outboundEffects,
      "redelivery must not send another reply",
    );
    const [conversation, extra] = cell.query<{
      id: string;
      orgId: string;
      propertyId: string;
      bindingId: string;
      channel: string;
      provider: string;
      fromNumber: string;
      toNumber: string;
    }>(
      `select id, org_id as orgId, property_id as propertyId, sms_number_id as bindingId, channel,
              provider, from_number as fromNumber, to_number as toNumber from calls`,
    );
    assert.ok(conversation);
    assert.equal(extra, undefined);
    assert.deepEqual(
      { ...conversation },
      {
        id: conversation.id,
        orgId: world.orgId,
        propertyId: world.propertyId,
        bindingId: BINDING_ID,
        channel: "sms",
        provider: "telnyx",
        fromNumber: SENDER,
        toNumber: NUMBER,
      },
    );
    assert.deepEqual(
      cell
        .query<{ callId: string }>("select call_id as callId from channel_messages")
        .map(({ callId }) => callId),
      [conversation.id, conversation.id],
    );
    assert.deepEqual(
      cell
        .query<{ content: string }>(
          "select content from call_turns where call_id = ? and role = 'caller' order by seq",
          conversation.id,
        )
        .map(({ content }) => content),
      [TEXT],
      "redelivery must not enqueue another caller turn",
    );
    observe("conversation", conversation);
    observe("messages", beforeReplay);
    observe("outboundEffects", outboundEffects);
  },
};
