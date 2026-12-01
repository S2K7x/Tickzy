/**
 * Postmark Domains API (account level; ADR-037). Facts from Postmark's docs (checked 2026-12-01): header
 * `X-Postmark-Account-Token`; `POST /domains {Name, ReturnPathDomain}`, `GET /domains/{id}`, `PUT /domains/{id}/verifyDkim`,
 * `PUT /domains/{id}/verifyReturnPath`, `DELETE /domains/{id}`, each returning the domain object (delete: `{ErrorCode,
 * Message}`); for a new domain the DKIM TXT record to publish is `DKIMPendingHost`/`DKIMPendingTextValue` until it is
 * verified, then `DKIMHost`/`DKIMTextValue`; the Return-Path must be a subdomain with a CNAME to
 * `ReturnPathDomainCNAMEValue` (pm.mtasv.net). Errors: JSON `{ErrorCode, Message}`, 422 for invalid input — 512 domain
 * already exists, 503 public domains refused, 516 invalid name. A verified domain lets the account send from any
 * address on it. The host is operator configuration, not customer input (no SSRF surface).
 */
export interface PostmarkDomain {
  id: number;
  name: string;
  dkimVerified: boolean;
  /** The DKIM TXT record the customer must have in DNS (pending while unverified, else the active one). */
  dkimHost: string | null;
  dkimValue: string | null;
  returnPathDomain: string | null;
  returnPathCname: string | null;
  returnPathVerified: boolean;
}

export class PostmarkAccountError extends Error {
  readonly status: number;
  readonly errorCode: number;
  constructor(status: number, errorCode: number, message: string) {
    super(message);
    this.name = "PostmarkAccountError";
    this.status = status;
    this.errorCode = errorCode;
  }
}

export interface PostmarkAccountClient {
  createDomain(name: string, returnPathDomain: string): Promise<PostmarkDomain>;
  getDomain(id: number): Promise<PostmarkDomain>;
  verifyDkim(id: number): Promise<PostmarkDomain>;
  verifyReturnPath(id: number): Promise<PostmarkDomain>;
  deleteDomain(id: number): Promise<void>;
}

interface RawDomain {
  ID?: number; Name?: string; DKIMVerified?: boolean; DKIMHost?: string; DKIMTextValue?: string; DKIMPendingHost?: string; DKIMPendingTextValue?: string;
  ReturnPathDomain?: string; ReturnPathDomainCNAMEValue?: string; ReturnPathDomainVerified?: boolean;
}

const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
export function toDomain(raw: RawDomain): PostmarkDomain {
  if (typeof raw.ID !== "number" || typeof raw.Name !== "string") throw new Error("unexpected Postmark domain response");
  // A pending key (new domain, or a rotation) is the one the customer still has to publish.
  const pending = str(raw.DKIMPendingHost, 300);
  return {
    id: raw.ID,
    name: raw.Name.toLowerCase(),
    dkimVerified: raw.DKIMVerified === true,
    dkimHost: pending ?? str(raw.DKIMHost, 300),
    dkimValue: pending ? str(raw.DKIMPendingTextValue, 2000) : str(raw.DKIMTextValue, 2000),
    returnPathDomain: str(raw.ReturnPathDomain, 253)?.toLowerCase() ?? null,
    returnPathCname: str(raw.ReturnPathDomainCNAMEValue, 253),
    returnPathVerified: raw.ReturnPathDomainVerified === true,
  };
}

export function createPostmarkAccountClient(opts: { accountToken: string; baseUrl?: string; fetchImpl?: typeof fetch; timeoutMs?: number }): PostmarkAccountClient {
  const base = (opts.baseUrl ?? "https://api.postmarkapp.com").replace(/\/+$/, "");
  const doFetch = opts.fetchImpl ?? fetch;
  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await doFetch(`${base}${path}`, {
      method,
      headers: { accept: "application/json", "x-postmark-account-token": opts.accountToken, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : method === "PUT" ? { body: "" } : {}),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
    const json = (await res.json().catch(() => ({}))) as { ErrorCode?: number; Message?: string };
    if (!res.ok) throw new PostmarkAccountError(res.status, typeof json.ErrorCode === "number" ? json.ErrorCode : 0, String(json.Message ?? `HTTP ${res.status}`).slice(0, 300));
    return json;
  }
  return {
    createDomain: async (name, returnPathDomain) => toDomain(await call("POST", "/domains", { Name: name, ReturnPathDomain: returnPathDomain }) as RawDomain),
    getDomain: async (id) => toDomain(await call("GET", `/domains/${id}`) as RawDomain),
    verifyDkim: async (id) => toDomain(await call("PUT", `/domains/${id}/verifyDkim`) as RawDomain),
    verifyReturnPath: async (id) => toDomain(await call("PUT", `/domains/${id}/verifyReturnPath`) as RawDomain),
    deleteDomain: async (id) => { await call("DELETE", `/domains/${id}`); },
  };
}
