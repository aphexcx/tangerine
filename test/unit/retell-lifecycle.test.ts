import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runLifecycle } from "../../src/retell/lifecycle/cli.js";
import {
  assertDesignatedNumber,
  auditNumber,
  enrollNumber,
  INACTIVITY_MS,
  LifecycleReader,
  validateOwnership,
} from "../../src/retell/lifecycle/policy.js";

const now = Date.parse("2026-11-04T00:00:00.000Z");
const number = "+15550002000";
const agentId = "agent_tangerine_test";
const protectedNumber = "+15550007777";
const input = {
  phoneNumber: number,
  agentId,
  purchasedAt: new Date(now - INACTIVITY_MS - 1).toISOString(),
  purchaseReference: "approved-test-receipt",
  confirmTestNumber: number,
};

function fixture() {
  const state = {
    number: {
      phone_number: number,
      phone_number_type: "retell-twilio",
      last_modification_timestamp: now - INACTIVITY_MS - 1,
    } as Record<string, unknown>,
    calls: [] as Record<string, unknown>[],
    chats: [] as Record<string, unknown>[],
  };
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname;
    expect(init?.method).not.toBe("DELETE");
    expect(init?.method).not.toBe("PATCH");
    if (path.startsWith("/get-phone-number/")) return Response.json(state.number);
    const body = JSON.parse(String(init?.body));
    if (path === "/v3/list-calls") {
      const field = Object.keys(body.filter_criteria)[0];
      return Response.json({
        items: state.calls.filter((c) => c[field ?? ""] === number),
        has_more: false,
      });
    }
    if (path === "/v3/list-chats") return Response.json({ items: state.chats, has_more: false });
    throw new Error("Unexpected endpoint");
  });
  return { state, fetcher, reader: new LifecycleReader("fake-key", [protectedNumber], fetcher) };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("explicit test-number enrollment", () => {
  it("requires exact confirmation and rejects the protected application before any API call", async () => {
    const f = fixture();
    await expect(enrollNumber(f.reader, { ...input, confirmTestNumber: "" }, now)).rejects.toThrow(
      /confirmation/,
    );
    await expect(
      enrollNumber(
        f.reader,
        { ...input, phoneNumber: protectedNumber, confirmTestNumber: protectedNumber },
        now,
      ),
    ).rejects.toThrow(/Protected/);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("refuses foreign voice/SMS agents, custom numbers and dynamic routing", async () => {
    for (const override of [
      { inbound_agents: [{ agent_id: "foreign" }] },
      { outbound_agents: [{ agent_id: "foreign" }] },
      { inbound_sms_agents: [{ agent_id: "foreign" }] },
      { outbound_sms_agent_id: "foreign" },
      { phone_number_type: "custom" },
      { inbound_webhook_url: "https://foreign.example" },
      { fallback_number: "+15550009999" },
    ]) {
      const f = fixture();
      Object.assign(f.state.number, override);
      await expect(
        enrollNumber(f.reader, { ...input, confirmExistingBindings: agentId }, now),
      ).rejects.toThrow();
    }
  });
  it("requires separate confirmation for existing intended bindings and records purchase baseline", async () => {
    const f = fixture();
    f.state.number.inbound_agents = [{ agent_id: agentId }];
    await expect(enrollNumber(f.reader, input, now)).rejects.toThrow(/Existing bindings/);
    const enrolled = await enrollNumber(
      f.reader,
      { ...input, confirmExistingBindings: agentId },
      now,
    );
    expect(enrolled.purchasedAt).toBe(input.purchasedAt);
    expect(enrolled.enrolledAt).toBe(new Date(now).toISOString());
    expect(enrolled.purchaseReference).toBe(input.purchaseReference);
    await expect(
      enrollNumber(
        f.reader,
        {
          ...input,
          confirmExistingBindings: agentId,
          purchasedAt: new Date(now + 1).toISOString(),
        },
        now,
      ),
    ).rejects.toThrow(/Future/);
  });
});

describe("fail-closed activity guard", () => {
  it("requires strictly more than 15 days and still refuses release without complete coverage", async () => {
    const f = fixture();
    const enrollment = await enrollNumber(f.reader, input, now);
    expect(await auditNumber(f.reader, enrollment, number, now)).toMatchObject({
      strictlyMoreThan15Days: true,
      coverageVerified: false,
      eligibleForRelease: false,
    });
    expect(
      await auditNumber(
        f.reader,
        { ...enrollment, purchasedAt: new Date(now - INACTIVITY_MS).toISOString() },
        number,
        now,
      ),
    ).toMatchObject({ strictlyMoreThan15Days: false });
  });
  it("counts inbound/outbound use by end time and supported messaging conservatively", async () => {
    const f = fixture();
    const enrollment = await enrollNumber(f.reader, input, now);
    f.state.calls = [
      {
        call_id: "inbound",
        from_number: "+15551111000",
        to_number: number,
        call_status: "ended",
        start_timestamp: now - INACTIVITY_MS - 1000,
        end_timestamp: now - 1000,
      },
      {
        call_id: "outbound",
        from_number: number,
        to_number: "+15551111000",
        call_status: "ended",
        start_timestamp: now - 500,
        end_timestamp: now - 100,
      },
    ];
    f.state.chats = [
      {
        chat_id: "sms",
        agent_id: agentId,
        chat_status: "ended",
        start_timestamp: now - 50,
        end_timestamp: now - 1,
      },
    ];
    expect(await auditNumber(f.reader, enrollment, number, now)).toMatchObject({
      callsObserved: 2,
      agentChatsObserved: 1,
      lastObservedActivityOrPurchase: new Date(now - 1).toISOString(),
      strictlyMoreThan15Days: false,
      eligibleForRelease: false,
    });
  });
  it("blocks ongoing calls/chats regardless of age and rejects absent timestamps", async () => {
    const f = fixture();
    const enrollment = await enrollNumber(f.reader, input, now);
    f.state.chats = [
      {
        chat_id: "sms",
        agent_id: agentId,
        chat_status: "ongoing",
        start_timestamp: now - INACTIVITY_MS - 1,
      },
    ];
    expect(await auditNumber(f.reader, enrollment, number, now)).toMatchObject({
      active: true,
      strictlyMoreThan15Days: false,
    });
    f.state.chats = [{ chat_id: "sms", agent_id: agentId, chat_status: "ended" }];
    await expect(auditNumber(f.reader, enrollment, number, now)).rejects.toThrow();
  });
  it("rejects changed ownership/configuration, mismatched enrollment and future clocks", async () => {
    const f = fixture();
    const enrollment = await enrollNumber(f.reader, input, now);
    await expect(auditNumber(f.reader, enrollment, "+15550002001", now)).rejects.toThrow(
      /not enrolled/,
    );
    f.state.number.last_modification_timestamp = now;
    await expect(auditNumber(f.reader, enrollment, number, now)).rejects.toThrow(/changed/);
    f.state.number.last_modification_timestamp = enrollment.lastModificationTimestamp;
    f.state.number.inbound_agents = [{ agent_id: "foreign" }];
    await expect(auditNumber(f.reader, enrollment, number, now)).rejects.toThrow(/Foreign/);
    delete f.state.number.inbound_agents;
    f.state.calls = [
      {
        call_id: "future",
        from_number: number,
        to_number: "+15551111000",
        call_status: "ended",
        start_timestamp: now + 1,
        end_timestamp: now + 2,
      },
    ];
    await expect(auditNumber(f.reader, enrollment, number, now)).rejects.toThrow(/clock/);
  });
  it("follows current cursor pagination and refuses repeated or missing cursors and API failures", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ items: [{ call_id: "one" }], has_more: true, pagination_key: "next" }),
      )
      .mockResolvedValueOnce(Response.json({ items: [{ call_id: "two" }], has_more: false }));
    expect(await new LifecycleReader("test", [], fetcher).activity("calls", {})).toHaveLength(2);
    expect(fetcher.mock.calls.every(([url]) => String(url).endsWith("/v3/list-calls"))).toBe(true);
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body)).pagination_key).toBe("next");
    for (const response of [
      { items: [], has_more: true },
      { items: [], has_more: true, pagination_key: "same" },
    ]) {
      const bad = vi.fn<typeof fetch>(async () => Response.json(response));
      await expect(new LifecycleReader("test", [], bad).activity("chats", {})).rejects.toThrow(
        /pagination/,
      );
    }
    await expect(
      new LifecycleReader(
        "test",
        [],
        vi.fn<typeof fetch>().mockResolvedValue(new Response("hidden secret", { status: 503 })),
      ).activity("calls", {}),
    ).rejects.toThrow("Retell read failed; activity coverage unavailable");
  });
});

describe("protected numbers from RETELL_PROTECTED_NUMBERS", () => {
  it("refuses a protected number on every lifecycle path before any API call", async () => {
    const f = fixture();
    await expect(f.reader.number(protectedNumber)).rejects.toThrow(/Protected/);
    expect(() => assertDesignatedNumber(protectedNumber, [protectedNumber])).toThrow(/Protected/);
    expect(() =>
      validateOwnership(
        { phone_number: protectedNumber, phone_number_type: "retell-twilio" },
        protectedNumber,
        agentId,
        [protectedNumber],
      ),
    ).toThrow(/Protected/);
    const enrollment = await enrollNumber(f.reader, input, now);
    await expect(
      auditNumber(f.reader, { ...enrollment, phoneNumber: protectedNumber }, protectedNumber, now),
    ).rejects.toThrow(/Protected/);
    expect(f.fetcher).toHaveBeenCalledTimes(1);
  });

  it("protects nothing by default", () => {
    expect(() => assertDesignatedNumber(protectedNumber, [])).not.toThrow();
  });

  it("CLI reads the list from the environment and fails closed on a malformed one", async () => {
    const f = fixture();
    vi.stubGlobal("fetch", f.fetcher);
    const audit = ["--number", protectedNumber, "--file", "/nonexistent/enrollment.json"];
    await expect(
      runLifecycle(audit, {
        RETELL_API_KEY: "fake-key",
        RETELL_PROTECTED_NUMBERS: ` +15550001111 , ${protectedNumber}`,
      }),
    ).rejects.toThrow(/Protected/);
    await expect(
      runLifecycle(audit, { RETELL_API_KEY: "fake-key", RETELL_PROTECTED_NUMBERS: "843-555-0142" }),
    ).rejects.toThrow(/RETELL_PROTECTED_NUMBERS/);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});

it("CLI enrollment is exclusive, audit defaults to read-only, and release never sends DELETE", async () => {
  const f = fixture();
  vi.stubGlobal("fetch", f.fetcher);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const directory = await mkdtemp(join(tmpdir(), "retell-enrollment-"));
  const file = join(directory, "number.json");
  const env = { RETELL_API_KEY: "fake-key" };
  const args = [
    "enroll",
    "--number",
    number,
    "--file",
    file,
    "--agent-id",
    agentId,
    "--purchased-at",
    input.purchasedAt,
    "--purchase-reference",
    input.purchaseReference,
    "--confirm-test-number",
    number,
  ];
  try {
    await runLifecycle(args, env);
    expect(JSON.parse(await readFile(file, "utf8")).phoneNumber).toBe(number);
    await expect(runLifecycle(args, env)).rejects.toThrow();
    await runLifecycle(["--number", number, "--file", file], env);
    await expect(
      runLifecycle(["release", "--number", number, "--file", file], env),
    ).rejects.toThrow(/Release refused/);
    expect(
      f.fetcher.mock.calls.every(([, opts]) => opts?.method === "GET" || opts?.method === "POST"),
    ).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
