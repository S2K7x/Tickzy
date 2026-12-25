import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import { ModelProviderError, type ModelProvider, type ModelResponse } from "./provider.ts";

/**
 * Anthropic adapter (ADR-013, ADR-059) on the official SDK, which retries 429/5xx and connection errors itself.
 * Thinking is left at the model's default (adaptive) and steered by `effort`; no sampling parameters (rejected by these
 * models). The host is operator configuration, never customer input. SDK logging is off: it can print request bodies.
 */
export function createAnthropicProvider(opts: { apiKey: string; baseUrl?: string; timeoutMs?: number; maxRetries?: number }): ModelProvider {
  const client = new Anthropic({
    apiKey: opts.apiKey, authToken: null, baseURL: opts.baseUrl ?? "https://api.anthropic.com",
    timeout: opts.timeoutMs ?? 60_000, maxRetries: opts.maxRetries ?? 2, logLevel: "off",
  });
  return {
    name: "anthropic",
    async complete(req) {
      let res: Anthropic.Message;
      try {
        res = await client.messages.create({
          model: req.model,
          max_tokens: req.maxTokens,
          system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: req.user }],
          // The helper drops keywords the API rejects (length and range limits); the gateway checks those afterwards.
          output_config: { effort: req.effort, format: { type: "json_schema", schema: jsonSchemaOutputFormat(req.schema as { type: "object" }).schema } },
        });
      } catch (err) {
        throw toProviderError(err);
      }
      const usage = {
        input: res.usage.input_tokens, cacheRead: res.usage.cache_read_input_tokens ?? 0,
        cacheWrite: res.usage.cache_creation_input_tokens ?? 0, output: res.usage.output_tokens,
      };
      const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).at(-1) ?? "";
      return { stop: stopOf(res.stop_reason), text, model: res.model, usage };
    },
  };
}

function stopOf(reason: string | null): ModelResponse["stop"] {
  if (reason === "end_turn") return "ok";
  if (reason === "refusal") return "refused";
  return reason === "max_tokens" ? "truncated" : "schema_failed";
}

/** Failures before the request reached the provider: nothing ran. */
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);

function toProviderError(err: unknown): ModelProviderError {
  if (err instanceof Anthropic.APIConnectionTimeoutError) return new ModelProviderError("timeout", { retryable: true, billed: "unknown" });
  if (err instanceof Anthropic.APIConnectionError) {
    let cause: unknown = err;
    for (let i = 0; i < 5 && cause instanceof Error; i++) {
      if (NOT_SENT.has(String((cause as { code?: unknown }).code))) return new ModelProviderError("unreachable", { retryable: true, billed: "no" });
      cause = cause.cause;
    }
    return new ModelProviderError("connection_lost", { retryable: true, billed: "unknown" });
  }
  if (err instanceof Anthropic.APIError && typeof err.status === "number") {
    const s = err.status;
    if (s === 429) return new ModelProviderError("rate_limited", { retryable: true, billed: "no" });
    if (s === 401 || s === 403) return new ModelProviderError("credentials_rejected", { retryable: false, billed: "no" });
    if (s === 402) return new ModelProviderError("provider_billing", { retryable: false, billed: "no" });
    if (s >= 500) return new ModelProviderError("provider_down", { retryable: true, billed: "no" });
    return new ModelProviderError(`http_${s}`, { retryable: false, billed: "no" });
  }
  // Anything else, e.g. an answer the SDK could not read: the model may have run.
  return new ModelProviderError("unexpected", { retryable: false, billed: "unknown" });
}
