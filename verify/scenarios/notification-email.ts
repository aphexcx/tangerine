import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import type { Scenario } from "../lib/scenario.js";

type Delivery = {
  id: string;
  contactId: string;
  kind: string;
  channel: string;
  recipient: string;
  status: string;
  attempts: number;
  lastError: string | null;
};

const WINDOW = "from=2000-01-01T00:00:00.000Z&to=2100-01-01T00:00:00.000Z";

export const notificationEmail: Scenario = {
  name: "notification-email",
  summary:
    "A test notification leaves the running image over SMTP after STARTTLS against the harness certificate, the fake mail server receives it for the contact, and the delivery reads back as sent.",
  proves: ["notifications.email_delivery"],
  line: { kind: "legacy" },
  sendsMail: true,
  async run({ cell, world, observe }) {
    const contact = await cell.api<{ id: string }>("POST", "/notification-contacts", {
      propertyId: world.propertyId,
      name: "Morgan Manager",
      email: "morgan@maplecourt.example",
      kinds: ["emergency"],
      digest: false,
    });
    const queued = await cell.api<{ deliveryId: string; status: string }>(
      "POST",
      `/notification-contacts/${contact.id}/test`,
      { propertyId: world.propertyId },
    );
    assert.equal(queued.status, "pending");

    const deliveriesPath = `/properties/${world.propertyId}/notification-deliveries?${WINDOW}`;
    const read = async () => (await cell.api<{ items: Delivery[] }>("GET", deliveriesPath)).items;
    let deliveries = await read();
    const deadline = Date.now() + 20_000;
    while (
      deliveries.some(({ status }) => status === "pending" || status === "sending") &&
      Date.now() < deadline
    ) {
      await setTimeout(100);
      deliveries = await read();
    }
    const unsettled = deliveries.filter(
      ({ status }) => status === "pending" || status === "sending",
    );
    assert.deepEqual(unsettled, [], "the test delivery did not settle within 20 seconds");
    assert.deepEqual(
      deliveries.map((d) => [
        d.id,
        d.contactId,
        d.kind,
        d.channel,
        d.recipient,
        d.status,
        d.attempts,
        d.lastError,
      ]),
      [
        [
          queued.deliveryId,
          contact.id,
          "test",
          "email",
          "morgan@maplecourt.example",
          "sent",
          1,
          null,
        ],
      ],
    );

    const response = await fetch(`${cell.harness.fakesUrl}/__verify/state`, {
      headers: { "x-verify-token": cell.harness.controlToken },
    });
    assert.equal(response.status, 200);
    const { journal } = (await response.json()) as {
      journal: { service: string; method: string; outcome: string; detail: unknown }[];
    };
    const mail = journal
      .filter(({ service }) => service === "smtp")
      .map(({ method, outcome, detail }) => ({ method, outcome, detail }));
    assert.deepEqual(mail, [
      {
        method: "DATA",
        outcome: "served",
        detail: {
          tls: true,
          mailFrom: "notifications@maplecourt.example",
          rcptTo: ["morgan@maplecourt.example"],
          from: "notifications@maplecourt.example",
          to: "morgan@maplecourt.example",
          subject: "Test notification for Maple Court",
        },
      },
    ]);
    observe("notification-email", {
      delivery: deliveries.map(({ kind, channel, recipient, status, attempts, lastError }) => ({
        kind,
        channel,
        recipient,
        status,
        attempts,
        lastError,
      })),
      mail,
    });
  },
};
