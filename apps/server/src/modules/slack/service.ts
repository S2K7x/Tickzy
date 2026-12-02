import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { AppError, newId } from "@tickzy/shared";
import { schema, withWorkspace, type Db, type Tx } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";
import { isUniqueViolation } from "../../lib/pg-errors.ts";
import { SLACK_BOT_SCOPES, SlackApiError, type SlackApi } from "../../lib/slack-api.ts";
import { connectionContext, type Vault } from "../../lib/vault.ts";

/**
 * Slack connection of a workspace (T-304a, ADR-038; threat model §6.2). One Slack workspace per Tickzy workspace and
 * vice versa (routing by team id). The bot token lives only in the vault; the API returns non-secret facts only.
 */
export interface PendingInstall { state: string; workspaceId: string; userId: string; createdAt: number }
export const PENDING_INSTALL_TTL_MS = 10 * 60 * 1000;

export interface SlackConnectionDto {
  id: string; team_id: string; team_name: string; bot_user_id: string; scopes: string[]; status: "active";
  connected_at: string; connected_by: string | null;
}
type Settings = { team_name?: string; bot_user_id?: string; app_id?: string; scopes?: string[]; installed_by?: string | undefined } & Record<string, unknown>;
type Connection = typeof schema.channelConnections.$inferSelect;

const toDto = (c: Connection): SlackConnectionDto => {
  const s = c.settings as Settings;
  return { id: c.id, team_id: c.externalTenantId ?? "", team_name: s.team_name ?? "", bot_user_id: s.bot_user_id ?? "", scopes: s.scopes ?? [], status: "active",
    connected_at: c.updatedAt.toISOString(), connected_by: s.installed_by ?? null };
};

async function audit(tx: Tx, ctx: MemberContext, action: string, id: string, metadata: Record<string, unknown>) {
  await tx.insert(schema.auditLog).values({ id: newId("auditLog"), workspaceId: ctx.workspaceId, actorType: ctx.actor.type, actorId: ctx.actor.id, action, targetType: "channel_connection", targetId: id, metadata });
}

const activeSlack = async (tx: Tx) => (await tx.select().from(schema.channelConnections)
  .where(and(eq(schema.channelConnections.kind, "slack"), eq(schema.channelConnections.status, "active"))).limit(1))[0] ?? null;

export interface SlackDeps { db: Db; api: SlackApi | null; vault: Vault | null; clientId: string | undefined; redirectUri: string; now?: () => number }

export function createSlackService(deps: SlackDeps) {
  const now = deps.now ?? Date.now;
  const configured = () => !!(deps.api && deps.vault && deps.clientId);
  const ready = () => {
    if (!configured()) throw new AppError("conflict", "Slack is not configured on this server (SLACK_CLIENT_ID, SLACK_CLIENT_SECRET, TOKEN_ENCRYPTION_KEYS).");
    return { api: deps.api!, vault: deps.vault! };
  };

  return {
    configured,

    status: (ctx: MemberContext) => withWorkspace(deps.db, ctx, async (tx) => {
      const c = await activeSlack(tx);
      return { configured: configured(), connection: c ? toDto(c) : null };
    }),

    /** Step 1: the Slack authorize URL plus the pending-install record the route stores in a cookie. */
    startInstall(ctx: MemberContext): { url: string; pending: PendingInstall } {
      ready();
      if (!ctx.userId) throw new AppError("forbidden", "Connecting Slack needs a signed-in admin (not an API token).");
      const pending: PendingInstall = { state: randomBytes(32).toString("base64url"), workspaceId: ctx.workspaceId, userId: ctx.userId, createdAt: now() };
      const url = new URL("https://slack.com/oauth/v2/authorize");
      url.search = new URLSearchParams({ client_id: deps.clientId!, scope: SLACK_BOT_SCOPES.join(","), user_scope: "", redirect_uri: deps.redirectUri, state: pending.state }).toString();
      return { url: url.href, pending };
    },

    /** Checks a callback against the pending install (same user, fresh, matching state). Throws a short error code. */
    checkCallback(pending: PendingInstall | null, state: string | undefined, userId: string | undefined): PendingInstall {
      if (!pending || !state || !userId) throw new Error("invalid_state");
      const a = Buffer.from(pending.state);
      const b = Buffer.from(state);
      if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error("invalid_state");
      if (now() - pending.createdAt > PENDING_INSTALL_TTL_MS) throw new Error("expired");
      if (pending.userId !== userId) throw new Error("invalid_state");
      return pending;
    },

    /** Step 2: exchange the code and store (or refresh) the connection. `ctx` was re-checked as an admin of the workspace. */
    async completeInstall(ctx: MemberContext, code: string): Promise<SlackConnectionDto> {
      const { api, vault } = ready();
      const result = await api.oauthAccess(code, deps.redirectUri);
      const settings: Settings = { team_name: result.team.name, bot_user_id: result.botUserId, app_id: result.appId, scopes: result.scope.split(",").filter(Boolean), installed_by: ctx.userId };
      try {
        return await withWorkspace(deps.db, ctx, async (tx) => {
          const existing = await activeSlack(tx);
          if (existing && existing.externalTenantId !== result.team.id) {
            throw new AppError("conflict", "This workspace is already connected to another Slack workspace; disconnect it first.");
          }
          const id = existing?.id ?? newId("channelConnection");
          const credentialsEnc = vault.seal(JSON.stringify({ bot_token: result.accessToken }), connectionContext(ctx.workspaceId, id));
          const [row] = existing
            ? await tx.update(schema.channelConnections).set({ credentialsEnc, settings, updatedAt: new Date() }).where(eq(schema.channelConnections.id, id)).returning()
            : await tx.insert(schema.channelConnections).values({ id, workspaceId: ctx.workspaceId, kind: "slack", externalTenantId: result.team.id, credentialsEnc, settings }).returning();
          await audit(tx, ctx, "slack.connected", id, { team_id: result.team.id, team_name: result.team.name, scopes: settings.scopes, reinstall: !!existing });
          return toDto(row!);
        });
      } catch (err) {
        // The Slack workspace already routes to another Tickzy workspace. Do NOT uninstall: that install is theirs too.
        if (isUniqueViolation(err)) throw new AppError("conflict", "This Slack workspace is already connected to another Tickzy workspace.");
        throw err;
      }
    },

    /** Disconnect: revoke at Slack (best effort), delete the token, disable the channels. */
    async disconnect(ctx: MemberContext): Promise<void> {
      const conn = await withWorkspace(deps.db, ctx, activeSlack);
      if (!conn) throw new AppError("not_found", "Slack is not connected");
      if (deps.api && deps.vault && conn.credentialsEnc) {
        try {
          const { bot_token } = JSON.parse(deps.vault.open(conn.credentialsEnc, connectionContext(conn.workspaceId, conn.id))) as { bot_token: string };
          await deps.api.appsUninstall(bot_token);
        } catch (err) {
          // Already revoked/uninstalled at Slack, or the key rotated away: still forget the token here.
          if (!(err instanceof SlackApiError)) throw err;
        }
      }
      await withWorkspace(deps.db, ctx, async (tx) => {
        await tx.update(schema.channelConnections).set({ status: "revoked", credentialsEnc: null, updatedAt: new Date() }).where(eq(schema.channelConnections.id, conn.id));
        await tx.update(schema.channelEndpoints).set({ status: "disabled", updatedAt: new Date() }).where(eq(schema.channelEndpoints.connectionId, conn.id));
        await audit(tx, ctx, "slack.disconnected", conn.id, { team_id: conn.externalTenantId });
      });
    },
  };
}
