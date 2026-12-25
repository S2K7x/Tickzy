/** What the gateway asks of a model provider (ADR-013, ADR-059). Adapters translate; they hold no policy. */
export type Effort = "low" | "medium" | "high";

export interface ModelRequest {
  model: string;
  effort: Effort;
  maxTokens: number;
  /** Trusted instructions (operator position). */
  system: string;
  /** Untrusted content, already encoded by the gateway (data position, SEC-11). */
  user: string;
  /** JSON Schema of the answer. */
  schema: Record<string, unknown>;
}

export interface TokenUsage {
  /** Uncached input tokens. */
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export interface ModelResponse {
  /** ok = finished normally; the other three have no usable text. */
  stop: "ok" | "refused" | "truncated" | "schema_failed";
  text: string;
  /** The model that answered, as the provider names it. */
  model: string;
  usage: TokenUsage;
}

/**
 * A call that produced no response. `code` is a short fixed word that is safe to store and log (never the provider's
 * message, which can quote the request). `billed: "unknown"` = the model may have run, e.g. a timeout.
 */
export class ModelProviderError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly billed: "no" | "unknown";
  constructor(code: string, opts: { retryable: boolean; billed: "no" | "unknown" }) {
    super(`AI provider error: ${code}`);
    this.name = "ModelProviderError";
    this.code = code;
    this.retryable = opts.retryable;
    this.billed = opts.billed;
  }
}

export interface ModelProvider {
  readonly name: string;
  complete(req: ModelRequest): Promise<ModelResponse>;
}
