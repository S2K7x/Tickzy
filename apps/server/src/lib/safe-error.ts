/**
 * What an error may leave behind in logs and error reports (TM-5, ADR-066). Database errors repeat the values of the
 * failed statement (customer emails, message texts) in their message, parameters and detail; those are dropped and the
 * codes that explain the failure are kept. Addresses and credentials are masked everywhere else.
 */
export interface SafeError { type: string; message: string; stack?: string; code?: string; cause?: SafeError }

const MAX_MESSAGE = 1000;
export function scrub(text: string): string {
  return text
    .slice(0, 20_000)
    .replace(/\b(Bearer|Basic)\s+\S+/gi, "$1 [secret]")
    .replace(/\b(tkz_live_|xox[a-z]-|xapp-|sk-|dev_usr_)[\w-]+/g, "[secret]")
    .replace(/\b([a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/@]{1,200}@/gi, "$1[secret]@")
    .replace(/([?&#](?:token|code|state|sig|signature|key|secret|password)=)[^\s&#"']+/gi, "$1[secret]")
    .replace(/[^\s@"'<>()[\]{},;:=]{1,64}@[^\s@"'<>()[\]{},;:=]{1,253}/g, "[email]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[secret]");
}

const frames = (stack: unknown) => typeof stack === "string" ? stack.split("\n").filter((l) => /^\s+at /.test(l)).slice(0, 30).map(scrub).join("\n") : "";

export function safeError(err: unknown, depth = 0): SafeError {
  if (typeof err !== "object" || err === null) return { type: typeof err, message: scrub(String(err)).slice(0, MAX_MESSAGE) };
  const e = err as Record<string, unknown> & { name?: string; message?: string; stack?: string };
  const stack = frames(e.stack);
  const withStack = stack ? { stack } : {};
  const cause = e.cause !== undefined && depth < 3 ? safeError(e.cause, depth + 1) : undefined;
  if ("query" in e && "params" in e) {
    // Drizzle: the statement (placeholders only) says what failed; the cause says why.
    const why = cause ?? { type: "Error", message: "unknown" };
    return { type: why.type, message: `query failed: ${why.message} [${String(e.query).replace(/\s+/g, " ").slice(0, 300)}]`, ...withStack, ...(why.code ? { code: why.code } : {}) };
  }
  if (typeof e.severity === "string" && typeof e.code === "string") {
    // PostgreSQL. Class 22 (invalid data) quotes the value itself; the others name tables, columns and constraints.
    const where = ["table", "column", "constraint", "routine"].filter((k) => typeof e[k] === "string").map((k) => `${k}=${String(e[k])}`).join(" ");
    return { type: "DatabaseError", code: e.code, message: `${e.code.startsWith("22") ? "invalid data" : scrub(String(e.message ?? ""))} (${e.code}${where ? ` ${where}` : ""})`.slice(0, MAX_MESSAGE), ...withStack };
  }
  return {
    type: String(e.constructor?.name && e.constructor.name !== "Object" ? e.constructor.name : e.name ?? "Error"),
    message: scrub(String(e.message ?? "")).slice(0, MAX_MESSAGE), ...withStack,
    ...(typeof e.code === "string" ? { code: e.code.slice(0, 60) } : {}), ...(cause ? { cause } : {}),
  };
}
