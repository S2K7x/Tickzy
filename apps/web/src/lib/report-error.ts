/**
 * Sends errors nobody handled to our own API, which passes them to error tracking (ADR-066). Failed requests are not
 * reported: the server knows about its own. At most five per page load, each once.
 */
const seen = new Set<string>();
const LIMIT = 5;

export function reportError(err: unknown): void {
  const e = err instanceof Error ? err : new Error(String(err));
  if (e.name === "ApiError" || e.name === "AbortError") return;
  // Firefox and Safari write "name@file:line:column"; the server reads Chrome's form.
  const stack = e.stack?.split("\n").map((l) => l.replace(/^(.*?)@(.+:\d+:\d+)$/, (_m, fn: string, at: string) => `    at ${fn || "<anonymous>"} (${at})`)).join("\n").slice(0, 8000);
  const key = `${e.name}:${e.message}`;
  if (seen.has(key) || seen.size >= LIMIT) return;
  seen.add(key);
  void fetch("/v1/client-errors", {
    method: "POST", credentials: "same-origin", keepalive: true, headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: e.name.slice(0, 100), message: e.message.slice(0, 1000), ...(stack ? { stack } : {}), path: window.location.pathname.slice(0, 300) }),
  }).catch(() => undefined);
}

export function installErrorReporting(): void {
  window.addEventListener("error", (event) => { if (event.error) reportError(event.error); });
  window.addEventListener("unhandledrejection", (event) => reportError(event.reason));
}
