import type { Config } from "../../config.ts";
import { createAnthropicProvider } from "./anthropic.ts";
import { createFakeProvider } from "./fake.ts";
import type { ModelProvider } from "./provider.ts";

/** The provider this server is configured with; null = AI is not available (config checked in config.ts). */
export function createModelProvider(c: Pick<Config, "AI_PROVIDER" | "ANTHROPIC_API_KEY" | "ANTHROPIC_API_URL">, opts: { timeoutMs?: number; maxRetries?: number } = {}): ModelProvider | null {
  if (c.AI_PROVIDER === "fake") return createFakeProvider();
  if (c.AI_PROVIDER === "anthropic" && c.ANTHROPIC_API_KEY) return createAnthropicProvider({ apiKey: c.ANTHROPIC_API_KEY, baseUrl: c.ANTHROPIC_API_URL, ...opts });
  return null;
}
