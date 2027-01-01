import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { AppError } from "@tickzy/shared";
import type { ErrorReporter } from "../../lib/error-reporter.ts";
import type { Metrics } from "../../lib/metrics.ts";
import { scrub } from "../../lib/safe-error.ts";
import type { RateLimitStore } from "../../http/rate-limit.ts";

const PER_IP_PER_MINUTE = 20;

/**
 * Errors of the web app (T-605, ADR-066). Browsers report to our own origin (the CSP allows no other), which passes them
 * on scrubbed. Open to signed-out pages, so: small, strictly shaped, limited per address, and capped again when sent on.
 */
export function clientErrorRoutes(deps: { reporter: ErrorReporter | null; metrics: Metrics | null; store: RateLimitStore; now?: () => number }) {
  return async function routes(app: FastifyInstance): Promise<void> {
    app.withTypeProvider<ZodTypeProvider>().post("/v1/client-errors", {
      bodyLimit: 16 * 1024,
      schema: {
        tags: ["operations"], summary: "Report an error of the web app (used by the app itself)", security: [],
        body: z.object({
          type: z.string().max(100), message: z.string().max(1000), stack: z.string().max(8000).optional(),
          /** The page's path, without query or fragment. */
          path: z.string().max(300).regex(/^\/[^?#]*$/), release: z.string().max(64).optional(),
        }).strict(),
        response: { 204: z.null() },
      },
    }, async (req, reply) => {
      const now = (deps.now ?? Date.now)();
      if (deps.store.hit(`client-error:${req.ip}`, 60_000, now).count > PER_IP_PER_MINUTE) throw new AppError("rate_limited", "Too many error reports");
      const { type, message, stack, path } = req.body;
      deps.metrics?.clientErrors.inc();
      req.log.warn({ browser_error: { type: scrub(type), message: scrub(message).slice(0, 300), path: scrub(path) } }, "browser error");
      const error = Object.assign(new Error(message), { stack });
      Object.defineProperty(error, "constructor", { value: { name: type.replace(/[^\w$]/g, "").slice(0, 60) || "Error" } });
      deps.reporter?.report({ error, platform: "javascript", tags: { surface: "web", path: scrub(path).slice(0, 200) } });
      return reply.code(204).send(null);
    });
  };
}
