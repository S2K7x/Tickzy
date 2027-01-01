import type { FastifyRequest } from "fastify";
import type { Level, LogFn, Logger } from "pino";
import type { ErrorReporter } from "./error-reporter.ts";
import { safeError } from "./safe-error.ts";

/**
 * One logger configuration for every process (architecture §12, TM-5): JSON lines without credentials, request bodies,
 * query strings (sign-in codes, signed links, searches) or the values of failed database statements. Everything logged at
 * error level or above is also reported (ADR-066), so "log it as an error" is the only thing code has to do.
 */
export function loggerOptions(level: string, reporter: ErrorReporter | null) {
  return {
    level: level as Level,
    redact: ["req.headers.authorization", "req.headers.cookie", 'req.headers["x-slack-signature"]', 'req.headers["x-tickzy-signature"]'],
    serializers: {
      err: (err: unknown) => { const safe = safeError(err); return { ...safe, stack: safe.stack ?? "" }; },
      req: (req: FastifyRequest) => ({ method: req.method, url: req.url?.split("?")[0], host: req.host, remoteAddress: req.ip }),
    },
    hooks: {
      logMethod(this: Logger, args: Parameters<LogFn>, method: LogFn, severity: number) {
        if (reporter && severity >= 50) {
          const [first, second] = args as unknown[];
          const fields = typeof first === "object" && first !== null ? (first as Record<string, unknown>) : {};
          const message = typeof first === "string" ? first : typeof second === "string" ? second : undefined;
          const requestId = this.bindings().reqId;
          reporter.report({
            error: first instanceof Error ? first : fields.err, ...(message ? { message } : {}), level: severity >= 60 ? "fatal" : "error",
            tags: { ...(typeof requestId === "string" ? { request_id: requestId } : {}), ...(typeof fields.alert === "string" ? { alert: fields.alert } : {}), ...(typeof fields.queue === "string" ? { queue: fields.queue } : {}) },
          });
        }
        method.apply(this, args);
      },
    },
  };
}
