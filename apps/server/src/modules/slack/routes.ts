import type { FastifyInstance, FastifyReply } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { AppError } from "@tickzy/shared";
import type { Db } from "@tickzy/db";
import { requireMember, WorkspaceHeader } from "../../http/auth.ts";
import { SlackApiError } from "../../lib/slack-api.ts";
import { MemberSlackRefused, type createMemberSlackService } from "./member-account.ts";
import { ENDPOINT_TYPES, INGESTION_MODES, INSTALL_RETURN, PENDING_INSTALL_TTL_MS, type PendingInstall, type createSlackService } from "./service.ts";

const Channel = z.object({
  slack_channel_id: z.string(), name: z.string(), is_private: z.boolean(), is_member: z.boolean(), is_ext_shared: z.boolean(),
  endpoint: z.object({ id: z.string(), endpoint_type: z.enum(ENDPOINT_TYPES), default_account_id: z.string().nullable(), status: z.enum(["active", "disabled"]),
    ingestion_mode: z.enum(INGESTION_MODES), emoji: z.string(), emoji_customers: z.boolean() }).nullable(),
});
const ChannelList = z.object({ data: z.array(Channel), truncated: z.boolean() });

const Connection = z.object({
  id: z.string(), team_id: z.string(), team_name: z.string(), bot_user_id: z.string(), scopes: z.array(z.string()), status: z.literal("active"),
  connected_at: z.string(), connected_by: z.string().nullable(),
});

function readPending(raw: string | undefined): PendingInstall | null {
  if (!raw || raw.length > 1000) return null;
  try {
    const p = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as PendingInstall;
    if (p.returnTo !== undefined && !INSTALL_RETURN.includes(p.returnTo)) return null;
    if (p.purpose !== undefined && p.purpose !== "member") return null;
    return typeof p.state === "string" && typeof p.workspaceId === "string" && typeof p.userId === "string" && typeof p.createdAt === "number" ? p : null;
  } catch {
    return null;
  }
}

/** Slack connection (T-304a, ADR-038). Admins only; the install is bound to the admin's session and workspace. */
export function slackRoutes(db: Db, service: ReturnType<typeof createSlackService>, members: ReturnType<typeof createMemberSlackService>, opts: { cookieSecure: boolean; publicOrigin: string }) {
  // `__Host-` (Secure, Path=/, no Domain): no subdomain can plant a pending install (install CSRF).
  const COOKIE = opts.cookieSecure ? "__Host-tz_slack" : "tz_slack";
  const cookieOptions = { httpOnly: true, secure: opts.cookieSecure, sameSite: "lax" as const, path: "/" };
  const back = (reply: FastifyReply, query: string, pending: PendingInstall | null) => {
    void reply.clearCookie(COOKIE, { path: "/" });
    if (pending?.purpose === "member") return reply.redirect(`${opts.publicOrigin}/settings/slack?${query.replace(/^(?:connected|error)=/, "member=").replace(/^member=1$/, "member=connected")}`, 302);
    const page = pending?.returnTo === "setup" ? "/setup?step=slack&" : "/settings/slack?";
    return reply.redirect(`${opts.publicOrigin}${page}${query}`, 302);
  };
  return async function routes(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>();
    r.get("/v1/channels/slack", {
      schema: { tags: ["channels"], summary: "Slack connection (no secrets); `configured` is false when the server has no Slack app", headers: WorkspaceHeader,
        response: { 200: z.object({ configured: z.boolean(), connection: Connection.nullable(),
          pending_erasure: z.array(z.object({ id: z.string(), team_name: z.string(), revoked_at: z.string().nullable(), erase_after: z.string().nullable() })) }) } },
    }, async (req) => service.status(await requireMember(db, req, "channels:manage")));

    r.post("/v1/channels/slack/install", {
      schema: { tags: ["channels"], summary: "Start connecting Slack: returns the Slack URL to open (sets a short-lived install cookie)", headers: WorkspaceHeader,
        body: z.object({ return_to: z.enum(INSTALL_RETURN).optional() }).strict().nullish(),
        response: { 200: z.object({ url: z.string() }) } },
    }, async (req, reply) => {
      const { url, pending } = service.startInstall(await requireMember(db, req, "channels:manage"), req.body?.return_to);
      void reply.setCookie(COOKIE, Buffer.from(JSON.stringify(pending)).toString("base64url"), { ...cookieOptions, maxAge: PENDING_INSTALL_TTL_MS / 1000 });
      return { url };
    });

    // Slack redirects the admin's browser here. No workspace header: the workspace comes from the pending install,
    // and the signed-in user must be the one who started it and still an admin of that workspace.
    r.get("/v1/channels/slack/oauth/callback", {
      schema: { tags: ["channels"], summary: "Slack OAuth callback (browser redirect)", security: [],
        querystring: z.object({ code: z.string().max(500).optional(), state: z.string().max(200).optional(), error: z.string().max(100).optional() }) },
    }, async (req, reply) => {
      const pending = readPending(req.cookies[COOKIE]);
      if (req.query.error) return back(reply, `error=${encodeURIComponent(req.query.error === "access_denied" ? "cancelled" : "slack_error")}`, pending);
      let checked: PendingInstall;
      try {
        checked = service.checkCallback(pending, req.query.state, req.principal?.type === "user" ? req.principal.userId : undefined);
      } catch (err) {
        return back(reply, `error=${(err as Error).message === "expired" ? "expired" : "invalid_state"}`, pending);
      }
      if (!req.query.code) return back(reply, "error=slack_error", pending);
      try {
        req.headers["tickzy-workspace"] = checked.workspaceId;
        if (checked.purpose === "member") {
          await members.complete(await requireMember(db, req, "issues:reply"), req.query.code);
          return back(reply, "connected=1", checked);
        }
        const ctx = await requireMember(db, req, "channels:manage");
        await service.completeInstall(ctx, req.query.code);
        return back(reply, "connected=1", checked);
      } catch (err) {
        if (err instanceof MemberSlackRefused) return back(reply, `error=${err.reason}`, checked);
        if (err instanceof AppError && err.code === "conflict") return back(reply, `error=${err.message.includes("another Tickzy") ? "taken" : "other_team"}`, checked);
        if (err instanceof AppError) return back(reply, "error=forbidden", checked);
        if (err instanceof SlackApiError) return back(reply, `error=${err.error === "enterprise_install_not_supported" ? "enterprise" : "slack_error"}`, checked);
        throw err;
      }
    });

    // Reply as user (T-306b, ADR-056): each member for themselves; the same Slack callback finishes it.
    r.get("/v1/channels/slack/me", {
      schema: { tags: ["channels"], summary: "Your own Slack account for replying as yourself (no secrets)", headers: WorkspaceHeader,
        response: { 200: z.object({ available: z.boolean(), team_name: z.string().nullable(), account: z.object({ name: z.string(), connected_at: z.string() }).nullable() }) } },
    }, async (req) => members.status(await requireMember(db, req, "issues:reply")));

    r.post("/v1/channels/slack/me/connect", {
      schema: { tags: ["channels"], summary: "Start authorising your own Slack account: returns the Slack URL to open (sets a short-lived cookie)", headers: WorkspaceHeader,
        response: { 200: z.object({ url: z.string() }) } },
    }, async (req, reply) => {
      const { url, pending } = await members.start(await requireMember(db, req, "issues:reply"));
      void reply.setCookie(COOKIE, Buffer.from(JSON.stringify(pending)).toString("base64url"), { ...cookieOptions, maxAge: PENDING_INSTALL_TTL_MS / 1000 });
      return { url };
    });

    r.delete("/v1/channels/slack/me", {
      schema: { tags: ["channels"], summary: "Stop replying as yourself in Slack (deletes your token and revokes it at Slack)", headers: WorkspaceHeader },
    }, async (req, reply) => { await members.disconnect(await requireMember(db, req, "issues:reply")); return reply.code(204).send(); });

    // ADR-044: erase a disconnected Slack workspace's data now instead of after the 30-day grace period. Irreversible.
    r.post("/v1/channels/slack/erase", {
      schema: { tags: ["channels"], summary: "Erase the data of a disconnected Slack workspace now (irreversible; audited)", headers: WorkspaceHeader,
        body: z.object({ connection_id: z.string().regex(/^chc_[0-9A-Za-z]{1,40}$/) }).strict(),
        response: { 200: z.object({ messages: z.number(), issues: z.number(), contacts: z.number(), identities: z.number(), channels: z.number(), events: z.number() }) } },
    }, async (req) => service.eraseNow(await requireMember(db, req, "channels:manage"), req.body.connection_id));

    r.get("/v1/channels/slack/channels", {
      schema: { tags: ["channels"], summary: "Slack channels Tickzy can see, with their configuration (live from Slack)", headers: WorkspaceHeader, response: { 200: ChannelList } },
    }, async (req) => service.listChannels(await requireMember(db, req, "channels:manage")));

    r.patch("/v1/channels/slack/channels", {
      schema: { tags: ["channels"], summary: "Enable/disable channels and set their type and customer account (bulk)", headers: WorkspaceHeader,
        body: z.object({ channels: z.array(z.object({
          slack_channel_id: z.string().regex(/^[CG][A-Z0-9]{4,30}$/), enabled: z.boolean(), endpoint_type: z.enum(ENDPOINT_TYPES).optional(),
          default_account_id: z.string().max(64).nullable().optional(),
          ingestion_mode: z.enum(INGESTION_MODES).optional(), emoji: z.string().max(64).optional(), emoji_customers: z.boolean().optional(),
        }).strict()).min(1).max(500) }).strict(),
        response: { 200: ChannelList } },
    }, async (req) => service.configureChannels(await requireMember(db, req, "channels:manage"), req.body.channels));

    r.delete("/v1/channels/slack", {
      schema: { tags: ["channels"], summary: "Disconnect Slack (revokes the app at Slack, deletes the token, disables its channels)", headers: WorkspaceHeader },
    }, async (req, reply) => { await service.disconnect(await requireMember(db, req, "channels:manage")); return reply.code(204).send(); });
  };
}
