/**
 * Slack Web API client (ADR-038). Facts (docs.slack.dev, 2026-12-02): `Authorization: Bearer <token>`; every response
 * carries `ok`; failures are `{ok:false, error}`; rate limits are HTTP 429 + `Retry-After` (seconds);
 * `oauth.v2.access` is form-encoded with the client credentials preferably as HTTP Basic. The host is operator
 * configuration (`SLACK_API_URL`), not customer input. Tokens are never included in errors.
 */
export class SlackApiError extends Error {
  readonly error: string;
  readonly retryAfterSeconds: number | null;
  constructor(error: string, retryAfterSeconds: number | null = null) {
    super(`Slack API error: ${error}`);
    this.name = "SlackApiError";
    this.error = error;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface SlackOAuthResult {
  accessToken: string;
  botUserId: string;
  appId: string;
  scope: string;
  team: { id: string; name: string };
}

/** A member's own authorisation (`authed_user`): the token acts as that person (ADR-056). */
export interface SlackUserOAuthResult { accessToken: string; userId: string; scopes: string[]; appId: string; teamId: string }

export interface SlackChannel {
  id: string; name: string; isPrivate: boolean; isMember: boolean; isExtShared: boolean; isArchived: boolean; numMembers: number | null;
}

export interface SlackUser {
  id: string; teamId: string; isBot: boolean; isStranger: boolean; deleted: boolean; email: string | null; name: string;
}

export interface SlackFile {
  id: string; name: string; mimetype: string; size: number; mode: string; isExternal: boolean; isDeleted: boolean;
  /** Where Slack serves the bytes (needs the token); must be checked to be Slack's file host before it is used. */
  downloadUrl: string | null;
}

export interface SlackApi {
  oauthAccess(code: string, redirectUri: string): Promise<SlackOAuthResult>;
  /** Exchanges the code of a user-scope authorisation; ignores any bot token Slack may add. */
  oauthUserAccess(code: string, redirectUri: string): Promise<SlackUserOAuthResult>;
  /** Revokes one token. */
  authRevoke(token: string): Promise<void>;
  appsUninstall(token: string): Promise<void>;
  /** One page of channels the bot can see (public + private it was invited to). */
  conversationsList(token: string, cursor?: string): Promise<{ channels: SlackChannel[]; nextCursor: string | null }>;
  usersInfo(token: string, user: string): Promise<SlackUser>;
  /** The Slack user with this email in the token's workspace, or null if none (`users_not_found`). Needs `users:read.email`. */
  usersLookupByEmail(token: string, email: string): Promise<SlackUser | null>;
  /** Sharing/state facts of one channel (ADR-041 leak guard). */
  conversationsInfo(token: string, channel: string): Promise<{ shared: boolean; archived: boolean; member: boolean }>;
  /** Current metadata of one file, including Slack Connect files whose event carried only an id. Needs `files:read`. */
  filesInfo(token: string, file: string): Promise<SlackFile>;
  /** Posts a message (JSON body); returns the channel and the new message's ts. */
  postMessage(token: string, message: { channel: string; text: string; thread_ts?: string | undefined; username?: string | undefined }): Promise<{ channel: string; ts: string }>;
}

export function createSlackApi(opts: { clientId: string; clientSecret: string; baseUrl?: string; fetchImpl?: typeof fetch; timeoutMs?: number }): SlackApi {
  const base = (opts.baseUrl ?? "https://slack.com").replace(/\/+$/, "");
  const doFetch = opts.fetchImpl ?? fetch;
  const basic = `Basic ${Buffer.from(`${encodeURIComponent(opts.clientId)}:${encodeURIComponent(opts.clientSecret)}`).toString("base64")}`;
  async function call(method: string, init: { auth: string; form?: Record<string, string>; query?: Record<string, string>; json?: Record<string, unknown> }): Promise<Record<string, unknown>> {
    const qs = init.query ? `?${new URLSearchParams(init.query)}` : "";
    const res = await doFetch(`${base}/api/${method}${qs}`, {
      method: init.form || init.json ? "POST" : "GET",
      headers: { authorization: init.auth, ...(init.form ? { "content-type": "application/x-www-form-urlencoded" } : init.json ? { "content-type": "application/json; charset=utf-8" } : {}) },
      ...(init.form ? { body: new URLSearchParams(init.form).toString() } : init.json ? { body: JSON.stringify(init.json) } : {}),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
    if (res.status === 429) {
      const retry = Number(res.headers.get("retry-after"));
      await res.arrayBuffer().catch(() => undefined);
      throw new SlackApiError("ratelimited", Number.isFinite(retry) && retry > 0 ? Math.min(retry, 3600) : 30);
    }
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (body.ok !== true) throw new SlackApiError(typeof body.error === "string" ? body.error.slice(0, 100) : `http_${res.status}`);
    return body;
  }
  return {
    async oauthAccess(code, redirectUri) {
      const b = await call("oauth.v2.access", { auth: basic, form: { code, redirect_uri: redirectUri } });
      const team = b.team as { id?: unknown; name?: unknown } | null | undefined;
      if (b.is_enterprise_install === true || !team || typeof team.id !== "string") throw new SlackApiError("enterprise_install_not_supported");
      if (b.token_type !== "bot" || typeof b.access_token !== "string" || typeof b.bot_user_id !== "string" || typeof b.app_id !== "string") throw new SlackApiError("unexpected_oauth_response");
      return { accessToken: b.access_token, botUserId: b.bot_user_id, appId: b.app_id, scope: String(b.scope ?? ""), team: { id: team.id, name: String(team.name ?? "").slice(0, 200) } };
    },
    async oauthUserAccess(code, redirectUri) {
      const b = await call("oauth.v2.access", { auth: basic, form: { code, redirect_uri: redirectUri } });
      const team = b.team as { id?: unknown } | null | undefined;
      const u = (b.authed_user ?? {}) as { id?: unknown; scope?: unknown; access_token?: unknown; token_type?: unknown };
      if (b.is_enterprise_install === true || !team || typeof team.id !== "string") throw new SlackApiError("enterprise_install_not_supported");
      if (u.token_type !== "user" || typeof u.access_token !== "string" || typeof u.id !== "string" || typeof b.app_id !== "string") throw new SlackApiError("unexpected_oauth_response");
      return { accessToken: u.access_token, userId: u.id, scopes: String(u.scope ?? "").split(",").filter(Boolean), appId: b.app_id, teamId: team.id };
    },
    async authRevoke(token) {
      await call("auth.revoke", { auth: `Bearer ${token}` });
    },
    async appsUninstall(token) {
      await call("apps.uninstall", { auth: basic, form: { token, client_id: opts.clientId, client_secret: opts.clientSecret } });
    },
    async conversationsList(token, cursor) {
      const b = await call("conversations.list", { auth: `Bearer ${token}`, query: { types: "public_channel,private_channel", exclude_archived: "true", limit: "200", ...(cursor ? { cursor } : {}) } });
      const channels = (Array.isArray(b.channels) ? b.channels : []).flatMap((c: Record<string, unknown>) => typeof c.id === "string" && typeof c.name === "string" ? [{
        id: c.id, name: c.name.slice(0, 200), isPrivate: c.is_private === true, isMember: c.is_member === true, isExtShared: c.is_ext_shared === true,
        isArchived: c.is_archived === true, numMembers: typeof c.num_members === "number" ? c.num_members : null,
      }] : []);
      const next = (b.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor;
      return { channels, nextCursor: typeof next === "string" && next ? next : null };
    },
    async conversationsInfo(token, channel) {
      const b = await call("conversations.info", { auth: `Bearer ${token}`, query: { channel } });
      const c = (b.channel ?? {}) as Record<string, unknown>;
      // Any kind of sharing — current, org-wide or pending — counts as shared.
      const pending = Array.isArray(c.pending_shared) && c.pending_shared.length > 0;
      return { shared: c.is_shared === true || c.is_ext_shared === true || c.is_org_shared === true || c.is_pending_ext_shared === true || pending,
        archived: c.is_archived === true, member: c.is_member === true };
    },
    async postMessage(token, m) {
      const b = await call("chat.postMessage", { auth: `Bearer ${token}`, json: { channel: m.channel, text: m.text, unfurl_links: false, unfurl_media: false,
        ...(m.thread_ts ? { thread_ts: m.thread_ts } : {}), ...(m.username ? { username: m.username } : {}) } });
      if (typeof b.ts !== "string") throw new SlackApiError("unexpected_post_response");
      return { channel: typeof b.channel === "string" ? b.channel : m.channel, ts: b.ts };
    },
    async filesInfo(token, file) {
      const f = ((await call("files.info", { auth: `Bearer ${token}`, query: { file, limit: "1" } })).file ?? {}) as Record<string, unknown>;
      if (f.id !== file) throw new SlackApiError("unexpected_file_response");
      const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
      return { id: file, name: str(f.name, 500) || str(f.title, 500), mimetype: str(f.mimetype, 100), size: typeof f.size === "number" && f.size > 0 ? Math.floor(f.size) : 0,
        mode: str(f.mode, 50), isExternal: f.is_external === true || f.mode === "external", isDeleted: f.mode === "tombstone" || f.is_tombstoned === true,
        downloadUrl: str(f.url_private_download, 2000) || str(f.url_private, 2000) || null };
    },
    async usersInfo(token, user) {
      return parseUser(await call("users.info", { auth: `Bearer ${token}`, query: { user } }));
    },
    async usersLookupByEmail(token, email) {
      try {
        return parseUser(await call("users.lookupByEmail", { auth: `Bearer ${token}`, query: { email } }));
      } catch (err) {
        if (err instanceof SlackApiError && err.error === "users_not_found") return null;
        throw err;
      }
    },
  };
}

function parseUser(b: Record<string, unknown>): SlackUser {
  const u = (b.user ?? {}) as { id?: unknown; team_id?: unknown; is_bot?: unknown; is_stranger?: unknown; deleted?: unknown; real_name?: unknown; name?: unknown;
    profile?: { email?: unknown; display_name?: unknown; real_name?: unknown } };
  if (typeof u.id !== "string") throw new SlackApiError("unexpected_user_response");
  const pick = (...v: unknown[]) => v.find((x): x is string => typeof x === "string" && x.trim().length > 0)?.trim().slice(0, 200) ?? "";
  const email = typeof u.profile?.email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(u.profile.email) ? u.profile.email.toLowerCase().slice(0, 320) : null;
  return { id: u.id, teamId: typeof u.team_id === "string" ? u.team_id : "", isBot: u.is_bot === true, isStranger: u.is_stranger === true, deleted: u.deleted === true,
    email, name: pick(u.profile?.display_name, u.profile?.real_name, u.real_name, u.name) || u.id };
}

/** Bot scopes requested at install (ADR-038 lists why each is needed). */
export const SLACK_BOT_SCOPES = ["channels:read", "groups:read", "channels:history", "groups:history", "chat:write", "chat:write.customize", "users:read", "users:read.email", "reactions:read", "files:read"];

/** User scopes a member grants to reply as themselves (ADR-056): posting only — nothing they can read. */
export const SLACK_USER_SCOPES = ["chat:write"];
