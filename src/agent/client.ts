import Anthropic from "@anthropic-ai/sdk";
import type { Config } from "../config.js";

export function createAnthropicClient(config: Pick<Config, "ANTHROPIC_API_KEY">): Anthropic {
  return new Anthropic({ apiKey: config.ANTHROPIC_API_KEY, maxRetries: 2, timeout: 60_000 });
}
