import { z } from "zod";
import type { Config } from "../config.js";
import { transcriptSchema } from "./protocol.js";

export const DEFAULT_RETELL_BASE_URL = "https://api.retellai.com";

export const retellCallSchema = z.object({
  call_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  agent_id: z.string().min(1).max(128),
  call_type: z.literal("phone_call"),
  direction: z.literal("inbound"),
  from_number: z.string().max(100),
  to_number: z.string().regex(/^\+[1-9]\d{6,14}$/),
  call_status: z.enum(["registered", "ongoing", "ended", "error", "not_connected"]),
  start_timestamp: z.number().int().nonnegative().max(8_640_000_000_000_000).optional(),
  end_timestamp: z.number().int().nonnegative().max(8_640_000_000_000_000).optional(),
  duration_ms: z.number().int().nonnegative().max(86_400_000).optional(),
  disconnection_reason: z.string().optional(),
  transcript_object: transcriptSchema.optional(),
});
export type RetellCall = z.infer<typeof retellCallSchema>;
export interface RetellApi {
  getCall(callId: string): Promise<RetellCall>;
}

export interface RetellClientOptions {
  onUnauthorized?: () => Promise<void>;
}

export class RetellClient implements RetellApi {
  private readonly baseUrl: string;
  private readonly token: () => string;

  constructor(
    token: string | (() => string),
    private readonly fetchImpl: typeof fetch = fetch,
    baseUrl: string = DEFAULT_RETELL_BASE_URL,
    private readonly options: RetellClientOptions = {},
  ) {
    this.token = typeof token === "function" ? token : () => token;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async getCall(callId: string): Promise<RetellCall> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(callId)) throw new Error("Invalid Retell call ID");
    let response = await this.fetchCall(callId);
    // The manager treats 401 and 403 alike, and a proxy in front of the gateway can answer
    // either for the same refused credential, so both get one refresh.
    if ((response.status === 401 || response.status === 403) && this.options.onUnauthorized) {
      await response.body?.cancel().catch(() => undefined);
      await this.options.onUnauthorized();
      response = await this.fetchCall(callId);
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error("Retell call lookup failed");
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        bytes += next.value.length;
        if (bytes > 2_097_152) throw new Error("Retell call response too large");
        chunks.push(next.value);
      }
    } finally {
      await reader.cancel();
    }
    const parsed = retellCallSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (!parsed.success || parsed.data.call_id !== callId)
      throw new Error("Retell call response invalid");
    return parsed.data;
  }

  private fetchCall(callId: string): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}/v2/get-call/${callId}`, {
      headers: { Authorization: `Bearer ${this.token()}` },
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
  }
}

export function createRetellClient(
  config: Config,
  tokenProvider?: () => string,
  options: RetellClientOptions = {},
): RetellClient {
  const token =
    config.RETELL_AUTH_MODE === "gateway"
      ? (tokenProvider ?? config.RETELL_GATEWAY_TOKEN)
      : config.RETELL_API_KEY;
  return new RetellClient(token, fetch, config.RETELL_BASE_URL, options);
}
