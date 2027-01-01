import { randomUUID } from "node:crypto";
import { safeError, scrub, type SafeError } from "./safe-error.ts";

/**
 * Error tracking (T-605, ADR-066): sends errors to Sentry's public envelope endpoint. Our own few lines instead of the
 * SDK, which hooks into every module and collects request data by default; this sends exactly the fields below.
 * Reporting never throws, never blocks and never logs at error level (it would report itself).
 */
export interface ErrorEvent { error: unknown; message?: string; level?: "warning" | "error" | "fatal"; platform?: "node" | "javascript"; tags?: Record<string, string>; fingerprint?: string }
export interface ErrorReporter { report(event: ErrorEvent): void; flush(timeoutMs: number): Promise<void> }

export function parseDsn(dsn: string): { url: string; key: string } {
  const u = new URL(dsn);
  const project = u.pathname.split("/").pop() ?? "";
  if (!u.username || !/^\d+$/.test(project)) throw new Error("SENTRY_DSN must look like https://<key>@<host>/<project>");
  return { url: `${u.protocol}//${u.host}${u.pathname.slice(0, -project.length)}api/${project}/envelope/`, key: u.username };
}

/** "    at name (file:line:column)" or "    at file:line:column" → a Sentry frame. */
function frameOf(line: string) {
  const at = line.trim().replace(/^at /, "");
  const open = at.endsWith(")") ? at.lastIndexOf(" (") : -1;
  const parts = (open >= 0 ? at.slice(open + 2, -1) : at).replace("file://", "").split(":");
  const colno = Number(parts.pop()), lineno = Number(parts.pop()), filename = parts.join(":");
  return filename && Number.isInteger(lineno) && Number.isInteger(colno)
    ? { function: open >= 0 ? at.slice(0, open) : "<anonymous>", filename, lineno, colno, in_app: !/node_modules|^node:/.test(filename) } : null;
}
/** Sentry wants the innermost call last. */
const stackFrames = (stack: string | undefined) => (stack ?? "").split("\n").map(frameOf).filter((f) => f !== null).reverse();

const MAX_PER_MINUTE = 60;
const MAX_SAME_PER_MINUTE = 3;

export function createErrorReporter(opts: { dsn: string; release: string; environment: string; role: string; fetchImpl?: typeof fetch; now?: () => number; onDrop?: (msg: string) => void }): ErrorReporter {
  const { url, key } = parseDsn(opts.dsn);
  const now = opts.now ?? Date.now;
  const inFlight = new Set<Promise<void>>();
  let minute = 0, total = 0, same = new Map<string, number>();

  return {
    report({ error, message, level = "error", platform = "node", tags = {}, fingerprint }) {
      try {
        const safe = error === undefined ? undefined : safeError(error);
        const text = scrub(message ?? safe?.message ?? "error").slice(0, 500);
        const id = fingerprint ?? `${text}|${safe?.type ?? ""}|${safe?.code ?? ""}|${safe?.stack?.split("\n")[0] ?? ""}`;
        // A failing dependency produces the same error thousands of times: enough to see it, not to use up the quota.
        const m = Math.floor(now() / 60_000);
        if (m !== minute) { minute = m; total = 0; same = new Map(); }
        const count = (same.get(id) ?? 0) + 1;
        same.set(id, count);
        if (count > MAX_SAME_PER_MINUTE || ++total > MAX_PER_MINUTE) return;
        const chain: SafeError[] = [];
        for (let e = safe; e; e = e.cause) chain.unshift(e); // oldest cause first
        const event = {
          event_id: randomUUID().replaceAll("-", ""), timestamp: now() / 1000, platform, level, release: opts.release, environment: opts.environment,
          logger: "tickzy", message: { formatted: text }, tags: { role: opts.role, ...tags }, fingerprint: [id],
          ...(chain.length ? { exception: { values: chain.map((e) => ({ type: e.type, value: e.message, ...(e.stack ? { stacktrace: { frames: stackFrames(e.stack) } } : {}) })) } } : {}),
        };
        const body = `${JSON.stringify({ event_id: event.event_id, sent_at: new Date(now()).toISOString() })}\n{"type":"event"}\n${JSON.stringify(event)}\n`;
        // Operator configuration, not a customer's address: no SSRF guard involved.
        const sending = (opts.fetchImpl ?? fetch)(url, {
          method: "POST", body, signal: AbortSignal.timeout(5_000), redirect: "error",
          headers: { "content-type": "application/x-sentry-envelope", "x-sentry-auth": `Sentry sentry_version=7, sentry_client=tickzy/1, sentry_key=${key}` },
        }).then((res) => { if (!res.ok) opts.onDrop?.(`error report refused: HTTP ${res.status}`); }, (err: unknown) => opts.onDrop?.(`error report not sent: ${safeError(err).message}`))
          .finally(() => inFlight.delete(sending));
        inFlight.add(sending);
      } catch { /* reporting must never cause a failure of its own */ }
    },
    async flush(timeoutMs) {
      await Promise.race([Promise.allSettled([...inFlight]), new Promise((r) => setTimeout(r, timeoutMs).unref())]);
    },
  };
}
