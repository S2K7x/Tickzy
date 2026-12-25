import type { AiRoute } from "@tickzy/db";
import type { Effort, TokenUsage } from "./provider.ts";

/**
 * Routes → models (ADR-013, ADR-059; choice per stage from ai-architecture.md §4) and their prices. Prices are whole
 * nano-dollars per token: $1 per million tokens = 1,000. Source: Anthropic first-party prices, checked 2026-12-25.
 */
export interface Price { input: number; cacheRead: number; cacheWrite: number; output: number }

export const PRICES = {
  // For prompts up to 100K tokens; longer ones cost five times as much. MAX_REQUEST_BYTES keeps every request below that.
  "claude-haiku-5-5": { input: 100, cacheRead: 10, cacheWrite: 125, output: 500 },
  "claude-sonnet-5-6": { input: 2_000, cacheRead: 100, cacheWrite: 2_500, output: 10_000 },
} as const satisfies Record<string, Price>;

export interface RouteConfig { model: keyof typeof PRICES; effort: Effort; maxTokens: number; maxBytes: number }

/** `maxTokens` includes the model's own reasoning. `maxBytes` limits instructions + data + schema of one request. */
export const ROUTES: Record<AiRoute, RouteConfig> = {
  triage: { model: "claude-haiku-5-5", effort: "low", maxTokens: 2_000, maxBytes: 32_000 },
  summary: { model: "claude-haiku-5-5", effort: "low", maxTokens: 4_000, maxBytes: 90_000 },
  draft: { model: "claude-sonnet-5-6", effort: "medium", maxTokens: 8_000, maxBytes: 90_000 },
};

/** Tokens the provider adds around a request (message framing, structured-output instructions). */
export const OVERHEAD_TOKENS = 2_000;
export const MAX_REQUEST_BYTES = 90_000;

export function costNanoUsd(price: Price, u: TokenUsage): number {
  return u.input * price.input + u.cacheRead * price.cacheRead + u.cacheWrite * price.cacheWrite + u.output * price.output;
}

/** Upper bound for one call: a token is at least one byte, everything is written to the cache, all output is used. */
export function worstCaseNanoUsd(price: Price, bytes: number, maxTokens: number): number {
  return (bytes + OVERHEAD_TOKENS) * Math.max(price.input, price.cacheWrite) + maxTokens * price.output;
}
