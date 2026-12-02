import type { FastifyInstance, FastifyReply } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { AppError } from "@tickzy/shared";
import type { Db } from "@tickzy/db";
import { requireMember, WorkspaceHeader } from "../../http/auth.ts";
import { SlackApiError } from "../../lib/slack-api.ts";
import { PENDING_INSTALL_TTL_MS, type PendingInstall, type createSlackService } from "./service.ts";

const Connection = z.object({
  id: z.string(), team_id: z.string(), team_name: z.string(), bot_user_id: z.string(), scopes: z.array(z.string()), status: z.literal("active"),
  connected_at: z.string(), connected_by: z.string().nullable(),
});

function readPending(raw: string | undefined): PendingInstall | null {
  if (!raw || raw.length > 1000) return null;
  try {
    const p = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as PendingInstall;
    return typeof p.state === "string" && typeof p.workspaceId === "string" && typeof p.userId === "string" && typeof p.createdAt === "number" ? p : null;
  } catch {
    return null;
  }
}

/** Slack connection (T-304a, ADR-038). Admins only; the install is bound to the admin's session and workspace. */
export function slackRoutes(db: Db, service: ReturnType<typeof createSlackService>, opts: { cookieSecure: boolean; publicOrigin: string }) {
  // `__Host-` (Secure, Path=/, no Domain): no subdomain can plant a pending install (install CSRF).
  const COOKIE = opts.cookieSecure ? "__Host-tz_slack" : "tz_slack";
  const cookieOptions = { httpOnly: true, secure: opts.cookieSecure, sameSite: "lax" as const, path: "/" };
  const back = (reply: FastifyReply, query: string) => {
    void reply.clearCookie(COOKIE, { path: "/" });
    return reply.redirect(`${opts.publicOrigin}/settings/slack?${query}`, 302);
  };
  return async function routes(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>();
    r.get("/v1/channels/slack", {
      schema: { tags: ["channels"], summary: "Slack connection (no secrets); `configured` is false when the server has no Slack app", headers: WorkspaceHeader,
        response: { 200: z.object({ configured: z.boolean(), connection: Connection.nullable() }) } },
    }, async (req) => service.status(await requireMember(db, req, "channels:manage")));

    r.post("/v1/channels/slack/install", {
      schema: { tags: ["channels"], summary: "Start connecting Slack: returns the Slack URL to open (sets a short-lived install cookie)", headers: WorkspaceHeader,
        response: { 200: z.object({ url: z.string() }) } },
    }, async (req, reply) => {
      const { url, pending } = service.startInstall(await requireMember(db, req, "channels:manage"));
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
      if (req.query.error) return back(reply, `error=${encodeURIComponent(req.query.error === "access_denied" ? "cancelled" : "slack_error")}`);
      let checked: PendingInstall;
      try {
        checked = service.checkCallback(pending, req.query.state, req.principal?.type === "user" ? req.principal.userId : undefined);
      } catch (err) {
        return back(reply, `error=${(err as Error).message === "expired" ? "expired" : "invalid_state"}`);
      }
      if (!req.query.code) return back(reply, "error=slack_error");
      try {
        req.headers["tickzy-workspace"] = checked.workspaceId;
        const ctx = await requireMember(db, req, "channels:manage");
        await service.completeInstall(ctx, req.query.code);
        return back(reply, "connected=1");
      } catch (err) {
        if (err instanceof AppError && err.code === "conflict") return back(reply, `error=${err.message.includes("another Tickzy") ? "taken" : "other_team"}`);
        if (err instanceof AppError) return back(reply, "error=forbidden");
        if (err instanceof SlackApiError) return back(reply, `error=${err.error === "enterprise_install_not_supported" ? "enterprise" : "slack_error"}`);
        throw err;
      }
    });

    r.delete("/v1/channels/slack", {
      schema: { tags: ["channels"], summary: "Disconnect Slack (revokes the app at Slack, deletes the token, disables its channels)", headers: WorkspaceHeader },
    }, async (req, reply) => { await service.disconnect(await requireMember(db, req, "channels:manage")); return reply.code(204).send(); });
  };
}
