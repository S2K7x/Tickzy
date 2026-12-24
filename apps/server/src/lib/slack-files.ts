import { isBlockedAddress } from "./outbound/ip-policy.ts";
import { OutboundBlockedError, safeFetch, type SafeFetchDeps } from "./outbound/safe-fetch.ts";

/** The file can never be imported; the message is shown to agents. Anything else thrown is retried. */
export class SlackFileError extends Error {}

export const SLACK_FILES_ORIGIN = "https://files.slack.com";
export type SlackFileDownload = (url: string, token: string, expected: { mimetype: string; size: number; maxBytes: number }) => Promise<Buffer>;

/**
 * Downloads a file's bytes with the workspace's bot token (T-305b-2b, threat model §6.2/§7). Slack: "Only send this
 * header to a Slack file host" — so the URL's origin must be exactly Slack's file host before the token is attached,
 * and redirects are never followed (Slack redirects to its login page when the token may not read the file).
 * Goes through `safeFetch`. `origin` differs only in development/tests, where that one origin may be on loopback.
 */
export function createSlackFileDownloader(opts: { origin?: string; deps?: SafeFetchDeps } = {}): SlackFileDownload {
  const origin = new URL(opts.origin ?? SLACK_FILES_ORIGIN).origin;
  const local = origin !== SLACK_FILES_ORIGIN;
  if (local && process.env.NODE_ENV === "production") throw new Error("Slack files are only downloaded from files.slack.com in production");
  const deps: SafeFetchDeps = { ...(local ? { isBlocked: (ip: string) => ip !== "127.0.0.1" && isBlockedAddress(ip) } : {}), ...opts.deps };
  return async (url, token, expected) => {
    let target: URL;
    try { target = new URL(url); } catch { throw new SlackFileError("Slack did not provide a download link."); }
    if (target.origin !== origin) throw new SlackFileError("The file is not stored on Slack's file server.");
    let res;
    try {
      res = await safeFetch(target, { headers: { authorization: `Bearer ${token}` }, maxRedirects: 0, maxBytes: expected.maxBytes, timeoutMs: 60_000, allowHttp: local && target.protocol === "http:" }, deps);
    } catch (err) {
      if (err instanceof OutboundBlockedError && err.reason === "too_large") throw new SlackFileError("Larger than 25 MB.");
      throw err;
    }
    if (res.status === 404 || res.status === 410) throw new SlackFileError("The file no longer exists in Slack.");
    if ((res.status >= 300 && res.status < 400) || res.status === 401 || res.status === 403) throw new SlackFileError("Slack did not allow Tickzy to download the file.");
    if (res.status !== 200) throw new Error(`Slack file download failed: HTTP ${res.status}`);
    // Slack can answer 200 with its login page instead of the file: HTML counts only for an HTML file of the right size.
    const html = String(res.headers["content-type"] ?? "").toLowerCase().startsWith("text/html");
    if (html && (expected.mimetype !== "text/html" || res.body.length !== expected.size)) throw new SlackFileError("Slack did not allow Tickzy to download the file.");
    if (res.body.length === 0) throw new SlackFileError("The file was empty.");
    return res.body;
  };
}
