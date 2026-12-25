import type { ModelProvider, ModelRequest, ModelResponse } from "./provider.ts";

/**
 * Deterministic provider for development and tests (ADR-013): no network, no cost to anyone, same answer for the same
 * request. By default it returns the smallest value the schema allows, clearly marked as fake; tests pass `respond`.
 * Refused in production by the config.
 */
export function createFakeProvider(respond?: (req: ModelRequest) => Partial<ModelResponse> | Promise<Partial<ModelResponse>>): ModelProvider & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    name: "fake",
    requests,
    async complete(req) {
      requests.push(req);
      const custom = (await respond?.(req)) ?? {};
      const text = custom.text ?? JSON.stringify(sample(req.schema));
      return {
        stop: "ok", model: req.model,
        usage: { input: Math.ceil(Buffer.byteLength(req.system + req.user) / 4), cacheRead: 0, cacheWrite: 0, output: Math.ceil(Buffer.byteLength(text) / 4) },
        ...custom, text,
      };
    },
  };
}

type Json = Record<string, unknown>;
function sample(s: Json): unknown {
  if ("const" in s) return s.const;
  if (Array.isArray(s.enum)) return s.enum[0];
  const options = (s.anyOf ?? s.oneOf) as Json[] | undefined;
  if (options?.length) return sample(options[0]!);
  switch (s.type) {
    case "object": {
      const props = Object.entries((s.properties ?? {}) as Record<string, Json>);
      return Object.fromEntries(props.filter(([k]) => ((s.required ?? []) as string[]).includes(k)).map(([k, v]) => [k, sample(v)]));
    }
    case "array": return Array.from({ length: Number(s.minItems ?? 0) }, () => sample((s.items ?? { type: "null" }) as Json));
    case "string": return "[fake AI]".padEnd(Number(s.minLength ?? 0), ".").slice(0, Number(s.maxLength ?? 1000));
    case "integer": case "number": return Number(s.minimum ?? 0);
    case "boolean": return false;
    default: return null;
  }
}
