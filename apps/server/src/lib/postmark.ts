import { PermanentDeliveryError } from "../modules/messages/delivery.ts";
import type { EmailMessage, EmailTransport } from "./email.ts";

/**
 * Postmark Email API client (ADR-015, ADR-034). Facts from Postmark's docs (checked 2026-11-27):
 * `POST /email` with `X-Postmark-Server-Token`; custom headers as `Headers: [{Name, Value}]` (a custom Message-ID is
 * supported); success → `{MessageID, ErrorCode: 0}`; HTTP 422 = invalid request or inactive recipient (ErrorCode
 * 406) — retrying cannot help; 429 and 5xx/503 can be retried (a 500 may mean the message was lost, so a retry can
 * rarely duplicate it). The host is operator configuration, not customer input, so no SSRF guard is involved.
 */
export interface PostmarkSend {
  From: string;
  To: string;
  Subject: string;
  TextBody: string;
  ReplyTo?: string;
  Headers?: { Name: string; Value: string }[];
  Tag?: string;
  Metadata?: Record<string, string>;
  MessageStream?: string;
}

export interface PostmarkClient {
  send(email: PostmarkSend): Promise<{ messageId: string }>;
}

/**
 * Suppressions API (ADR-058; docs checked 2026-12-25), per message stream of the operator's server: `GET
 * /message-streams/{stream}/suppressions/dump?EmailAddress=` → `{Suppressions: [{EmailAddress, SuppressionReason:
 * HardBounce|SpamComplaint|ManualSuppression, Origin: Recipient|Customer|Admin, CreatedAt}]}`; `POST …/suppressions/delete
 * {Suppressions: [{EmailAddress}]}` → HTTP 200 with a `Status` of Deleted or Failed per address. Spam complaints cannot be deleted.
 */
export interface SuppressionClient {
  /** Why the provider sends nothing to this address; null when it does send. */
  suppression(email: string): Promise<{ reason: string } | null>;
  /** False: the provider refused. */
  unsuppress(email: string): Promise<boolean>;
}
const STREAM = "outbound";
const SUPPRESSION_TIMEOUT_MS = 5_000;

/** Postmark refused for good (HTTP 422): wrong address, suppressed recipient, invalid content. */
export class PostmarkRejected extends PermanentDeliveryError {
  readonly errorCode: number;
  constructor(errorCode: number, message: string, to?: string) {
    super(errorCode === 406
      ? "The recipient's address is inactive at our email provider (an earlier hard bounce, spam complaint or suppression)."
      : `The email provider rejected the message: ${message}`,
    errorCode === 406 && to ? { blocked_recipient: to.toLowerCase() } : undefined);
    this.name = "PostmarkRejected";
    this.errorCode = errorCode;
  }
}

/** Header values must never carry line breaks (header injection). */
export const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").trim();

export function createPostmarkClient(opts: { serverToken: string; baseUrl?: string; fetchImpl?: typeof fetch; timeoutMs?: number }): PostmarkClient & SuppressionClient {
  const base = (opts.baseUrl ?? "https://api.postmarkapp.com").replace(/\/+$/, "");
  const doFetch = opts.fetchImpl ?? fetch;
  async function suppressions(method: "GET" | "POST", path: string, body?: unknown): Promise<Record<string, unknown>[]> {
    const res = await doFetch(`${base}/message-streams/${STREAM}/suppressions/${path}`, {
      method,
      headers: { accept: "application/json", "x-postmark-server-token": opts.serverToken, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(SUPPRESSION_TIMEOUT_MS),
    });
    const json = (await res.json().catch(() => ({}))) as { Suppressions?: unknown };
    // Never read an unexpected answer as "not suppressed". The address stays out of the error (it is logged).
    if (res.status !== 200 || !Array.isArray(json.Suppressions)) throw new Error(`Postmark suppressions HTTP ${res.status}`);
    return json.Suppressions as Record<string, unknown>[];
  }
  const entryFor = (rows: Record<string, unknown>[], email: string) => rows.find((r) => String(r.EmailAddress ?? "").toLowerCase() === email.toLowerCase());
  return {
    async suppression(email) {
      const row = entryFor(await suppressions("GET", `dump?EmailAddress=${encodeURIComponent(email)}`), email);
      return row ? { reason: String(row.SuppressionReason ?? "") } : null;
    },
    async unsuppress(email) {
      return entryFor(await suppressions("POST", "delete", { Suppressions: [{ EmailAddress: email }] }), email)?.Status === "Deleted";
    },
    async send(email) {
      const res = await doFetch(`${base}/email`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "x-postmark-server-token": opts.serverToken },
        // Never tracking pixels or rewritten links, whatever the server is set to at Postmark (promised in docs/legal/privacy-policy.md).
        body: JSON.stringify({ MessageStream: STREAM, TrackOpens: false, TrackLinks: "None", ...email, Subject: oneLine(email.Subject), From: oneLine(email.From), To: oneLine(email.To) }),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      });
      const body = (await res.json().catch(() => ({}))) as { MessageID?: string; ErrorCode?: number; Message?: string };
      if (res.status === 200 && body.ErrorCode === 0 && body.MessageID) return { messageId: body.MessageID };
      if (res.status === 422) throw new PostmarkRejected(body.ErrorCode ?? 0, (body.Message ?? "invalid request").slice(0, 300), oneLine(email.To));
      // 401 (bad token), 429, 5xx, maintenance: retryable from the message's point of view; the text never includes the token.
      throw new Error(`Postmark HTTP ${res.status} (ErrorCode ${body.ErrorCode ?? "?"}): ${(body.Message ?? "").slice(0, 200)}`);
    },
  };
}

/** System email (sign-in links, invitations) through Postmark — replaces the console transport in production. */
export class PostmarkEmailTransport implements EmailTransport {
  private readonly client: PostmarkClient;
  private readonly from: string;
  constructor(client: PostmarkClient, from: string) {
    this.client = client;
    this.from = from;
  }
  async send(message: EmailMessage): Promise<void> {
    await this.client.send({ From: this.from, To: message.to, Subject: message.subject, TextBody: message.text, Tag: "system" });
  }
}
