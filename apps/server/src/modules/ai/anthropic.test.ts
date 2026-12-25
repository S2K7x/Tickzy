import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createAnthropicProvider } from "./anthropic.ts";
import type { ModelProviderError } from "./provider.ts";

/** The real SDK against a local HTTP server speaking the Messages API. */
let server: Server | null = null;
afterEach(() => { server?.closeAllConnections(); server?.close(); server = null; });

type Reply = { status: number; body: unknown } | "hang" | "drop";
async function start(replies: Reply[], opts: { timeoutMs?: number; maxRetries?: number } = {}) {
  const seen: { req: IncomingMessage; body: Record<string, unknown> }[] = [];
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const reply = replies[Math.min(seen.length, replies.length - 1)]!;
      seen.push({ req, body: JSON.parse(raw) });
      if (reply === "hang") return;
      if (reply === "drop") { req.socket.destroy(); return; }
      res.writeHead(reply.status, { "content-type": "application/json", "retry-after-ms": "1" }).end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { seen, provider: createAnthropicProvider({ apiKey: "test-key-123", baseUrl: `http://127.0.0.1:${port}`, maxRetries: 0, ...opts }) };
}
const message = (over: Record<string, unknown> = {}) => ({
  status: 200,
  body: {
    id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "end_turn", stop_sequence: null,
    content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text: '{"title":"Hi"}' }],
    usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 40 }, ...over,
  },
});
const error = (status: number, type = "api_error") => ({ status, body: { type: "error", error: { type, message: "quotes the customer's text" } } });
const schema = z.toJSONSchema(z.object({ title: z.string().min(1).max(80) })) as Record<string, unknown>;
const request = { model: "claude-haiku-5-5", effort: "low" as const, maxTokens: 2000, system: "Rules", user: "[]", schema };
const failure = async (p: Promise<unknown>) => p.then(() => { throw new Error("expected a failure"); }, (e: ModelProviderError) => e);

describe("anthropic adapter", () => {
  it("sends instructions as system, data as user, and a schema the API accepts", async () => {
    const { seen, provider } = await start([message()]);
    const res = await provider.complete(request);
    expect(res).toEqual({ stop: "ok", text: '{"title":"Hi"}', model: "claude-haiku-5-5", usage: { input: 10, cacheWrite: 20, cacheRead: 30, output: 40 } });
    expect(seen[0]!.req.url).toBe("/v1/messages");
    expect(seen[0]!.req.headers.authorization).toBe("Bearer test-key-123");
    expect(seen[0]!.body).toMatchObject({
      model: "claude-haiku-5-5", max_tokens: 2000, system: [{ type: "text", text: "Rules" }], messages: [{ role: "user", content: "[]" }],
      output_config: { effort: "low", format: { type: "json_schema", schema: { type: "object", required: ["title"], additionalProperties: false } } },
    });
    const title = (seen[0]!.body as { output_config: { format: { schema: { properties: { title: object } } } } }).output_config.format.schema.properties.title;
    expect(title).not.toHaveProperty("maxLength");
    for (const k of ["temperature", "top_p", "top_k", "thinking"]) expect(seen[0]!.body).not.toHaveProperty(k);
  });

  it.each([["refusal", "refused"], ["max_tokens", "truncated"], ["schema_enforcement_failed", "schema_failed"], ["something_new", "schema_failed"]])("maps stop reason %s to %s", async (reason, stop) => {
    const { provider } = await start([message({ stop_reason: reason, content: [] })]);
    expect(await provider.complete(request)).toMatchObject({ stop, text: "" });
  });

  it.each([[429, "rate_limited", true], [529, "provider_down", true], [401, "credentials_rejected", false], [402, "provider_billing", false], [400, "http_400", false]])("HTTP %i → %s, not billed, without the provider's message", async (status, code, retryable) => {
    const { provider } = await start([error(status)]);
    const e = await failure(provider.complete(request));
    expect(e).toMatchObject({ name: "ModelProviderError", code, retryable, billed: "no" });
    expect(`${e.message}${JSON.stringify(e)}`).not.toContain("customer");
  });

  it("retries an overloaded provider", async () => {
    const { seen, provider } = await start([error(529), message()], { maxRetries: 2 });
    expect((await provider.complete(request)).stop).toBe("ok");
    expect(seen).toHaveLength(2);
  });

  it("treats a timeout or a lost connection as possibly billed, an unreachable host as not", async () => {
    expect(await failure((await start(["hang"], { timeoutMs: 200 })).provider.complete(request))).toMatchObject({ code: "timeout", retryable: true, billed: "unknown" });
    server!.closeAllConnections(); server!.close();
    const { provider } = await start(["drop"]);
    expect(await failure(provider.complete(request))).toMatchObject({ code: "connection_lost", billed: "unknown" });
    server!.closeAllConnections();
    await new Promise((r) => server!.close(r));
    expect(await failure(provider.complete(request))).toMatchObject({ code: "unreachable", retryable: true, billed: "no" });
  });
});
