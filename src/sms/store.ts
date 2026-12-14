import { and, desc, eq } from "drizzle-orm";
import type { Db, StorageDb } from "../db/client.js";
import {
  type Call,
  type ChannelMessage,
  calls,
  channelMessages,
  type SmsNumber,
  smsInboundIds,
  smsNumbers,
  smsOptOuts,
  smsSuppressions,
} from "../db/schema.js";

export function findSmsNumber(db: Db, e164: string): Promise<SmsNumber | null> {
  return db.query.smsNumbers
    .findFirst({ where: and(eq(smsNumbers.e164, e164), eq(smsNumbers.active, true)) })
    .then((row) => row ?? null);
}

export function findOpenSmsCall(
  db: Db,
  smsNumberId: string,
  fromNumber: string,
): Promise<Call | null> {
  return db.query.calls
    .findFirst({
      where: and(
        eq(calls.channel, "sms"),
        eq(calls.status, "in_progress"),
        eq(calls.smsNumberId, smsNumberId),
        eq(calls.fromNumber, fromNumber),
      ),
      orderBy: desc(calls.startedAt),
    })
    .then((row) => row ?? null);
}

export async function recordInboundMessage(
  db: StorageDb,
  input: {
    localId: string;
    callId: string;
    orgId: string;
    provider: "telnyx";
    providerMessageId: string;
    fromNumber: string;
    toNumber: string;
    body: string;
    media: string[];
  },
): Promise<ChannelMessage | null> {
  const [row] = await db
    .insert(channelMessages)
    .values({
      localId: input.localId,
      callId: input.callId,
      orgId: input.orgId,
      provider: input.provider,
      providerMessageId: input.providerMessageId,
      direction: "inbound",
      fromNumber: input.fromNumber,
      toNumber: input.toNumber,
      body: input.body,
      media: input.media,
      status: "received",
    })
    .onConflictDoNothing()
    .returning();
  return row ?? null;
}

export async function recordOutboundMessage(
  db: StorageDb,
  input: {
    localId: string;
    callId: string;
    orgId: string;
    provider: "telnyx";
    providerMessageId: string | null;
    fromNumber: string;
    toNumber: string;
    body: string;
    status: "queued" | "sent" | "failed";
    errorCode: string | null;
  },
): Promise<ChannelMessage> {
  const [row] = await db
    .insert(channelMessages)
    .values({
      localId: input.localId,
      callId: input.callId,
      orgId: input.orgId,
      provider: input.provider,
      providerMessageId: input.providerMessageId,
      direction: "outbound",
      fromNumber: input.fromNumber,
      toNumber: input.toNumber,
      body: input.body,
      media: [],
      status: input.status,
      errorCode: input.errorCode,
    })
    .returning();
  if (!row) throw new Error("channel message insert returned no row");
  return row;
}

export async function updateMessageStatus(
  db: Db,
  provider: "telnyx",
  providerMessageId: string,
  status: string,
  errorCode: string | null,
): Promise<void> {
  await db
    .update(channelMessages)
    .set({ status, errorCode })
    .where(
      and(
        eq(channelMessages.provider, provider),
        eq(channelMessages.providerMessageId, providerMessageId),
      ),
    );
}

export async function suppressionStatus(
  db: Db,
  orgId: string,
  e164: string,
): Promise<string | null> {
  const row = await db.query.smsSuppressions.findFirst({
    where: and(eq(smsSuppressions.orgId, orgId), eq(smsSuppressions.e164, e164)),
  });
  return row?.status ?? null;
}

export async function optOutStatus(
  db: Db,
  smsNumberId: string,
  e164: string,
): Promise<string | null> {
  const row = await db.query.smsOptOuts.findFirst({
    where: and(eq(smsOptOuts.smsNumberId, smsNumberId), eq(smsOptOuts.e164, e164)),
  });
  return row?.status ?? null;
}

export async function upsertSuppression(
  db: StorageDb,
  input: {
    orgId: string;
    e164: string;
    status: "opted_out" | "opted_in";
    source: string;
  },
): Promise<void> {
  await db
    .insert(smsSuppressions)
    .values(input)
    .onConflictDoUpdate({
      target: [smsSuppressions.orgId, smsSuppressions.e164],
      set: { status: input.status, source: input.source, updatedAt: new Date() },
    });
}

export async function upsertOptOut(
  db: StorageDb,
  input: {
    smsNumberId: string;
    e164: string;
    status: "opted_out" | "opted_in";
    source: string;
  },
): Promise<void> {
  await db
    .insert(smsOptOuts)
    .values(input)
    .onConflictDoUpdate({
      target: [smsOptOuts.smsNumberId, smsOptOuts.e164],
      set: { status: input.status, source: input.source, updatedAt: new Date() },
    });
}

export async function claimInbound(db: StorageDb, providerMessageId: string): Promise<boolean> {
  const rows = await db
    .insert(smsInboundIds)
    .values({ provider: "telnyx", providerMessageId })
    .onConflictDoNothing()
    .returning();
  return rows.length > 0;
}
