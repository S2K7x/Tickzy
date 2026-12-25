import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { AppError, can, newId } from "@tickzy/shared";
import { schema, withWorkspace, type Db, type Tx } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";
import { isUniqueViolation } from "../../lib/pg-errors.ts";
import { SLACK_USER_SCOPES, SlackApiError } from "../../lib/slack-api.ts";
import { connectionContext, memberSlackContext, type Vault } from "../../lib/vault.ts";
import type { PendingInstall, SlackDeps } from "./service.ts";

/**
 * Reply as user (T-306b, FR-2.4, ADR-056): a member authorises Slack themselves and their replies are then posted with
 * their own user token. The row is personal by RLS (app.user_id), so every access here runs as that member.
 */
export interface MemberSlackDto { available: boolean; team_name: string | null; account: { name: string; connected_at: string } | null }

/** Why an authorisation was refused; the callback turns it into `/settings/slack?member=<reason>`. */
export class MemberSlackRefused extends Error {
  readonly reason: "wrong_workspace" | "taken" | "not_connected" | "slack_error";
  constructor(reason: MemberSlackRefused["reason"]) {
    super(`slack member authorisation refused: ${reason}`);
    this.name = "MemberSlackRefused";
    this.reason = reason;
  }
}

const activeSlack = (tx: Tx) => tx.select().from(schema.channelConnections)
  .where(and(eq(schema.channelConnections.kind, "slack"), eq(schema.channelConnections.status, "active"))).limit(1);

async function audit(tx: Tx, workspaceId: string, actor: { type: "user" | "system" | "api_token"; id: string | null }, action: string, id: string, metadata: Record<string, unknown>) {
  await tx.insert(schema.auditLog).values({ id: newId("auditLog"), workspaceId, actorType: actor.type, actorId: actor.id, action, targetType: "member_slack_account", targetId: id, metadata });
}

/** The member's own Slack token on this connection, or null. The transaction must run as that member (RLS). */
export async function memberSlackToken(tx: Tx, vault: Vault, connectionId: string): Promise<{ accountId: string; slackUserId: string; token: string } | null> {
  const [row] = await tx.select().from(schema.memberSlackAccounts).where(eq(schema.memberSlackAccounts.connectionId, connectionId));
  if (!row) return null;
  const { user_token: token } = JSON.parse(vault.open(row.credentialsEnc, memberSlackContext(row.workspaceId, row.id))) as { user_token: string };
  return { accountId: row.id, slackUserId: row.slackUserId, token };
}

/** Slack no longer accepts the member's token: forget exactly that authorisation (not one made meanwhile). */
export async function forgetRefusedAccount(db: Db, ctx: { workspaceId: string; userId: string }, accountId: string, error: string): Promise<void> {
  await withWorkspace(db, ctx, async (tx) => {
    const [gone] = await tx.delete(schema.memberSlackAccounts).where(eq(schema.memberSlackAccounts.id, accountId)).returning({ slackUserId: schema.memberSlackAccounts.slackUserId });
    if (gone) await audit(tx, ctx.workspaceId, { type: "system", id: null }, "slack.member_disconnected", accountId, { user_id: ctx.userId, slack_user_id: gone.slackUserId, reason: error });
  });
}

export function createMemberSlackService(deps: SlackDeps) {
  const now = deps.now ?? Date.now;
  const configured = () => !!(deps.api && deps.vault && deps.clientId);
  const person = (ctx: MemberContext) => {
    if (!ctx.userId) throw new AppError("forbidden", "This needs a signed-in member (not an API token).");
    return ctx.userId;
  };

  return {
    async status(ctx: MemberContext): Promise<MemberSlackDto> {
      person(ctx);
      return withWorkspace(deps.db, ctx, async (tx) => {
        const [conn] = await activeSlack(tx);
        if (!conn || !configured()) return { available: false, team_name: null, account: null };
        const [row] = await tx.select().from(schema.memberSlackAccounts).where(eq(schema.memberSlackAccounts.connectionId, conn.id));
        return { available: true, team_name: String((conn.settings as { team_name?: string }).team_name ?? ""),
          account: row ? { name: row.slackName, connected_at: row.connectedAt.toISOString() } : null };
      });
    },

    /** Slack's authorize URL for the member's own consent: user scopes only, the connected Slack workspace suggested. */
    async start(ctx: MemberContext): Promise<{ url: string; pending: PendingInstall }> {
      const userId = person(ctx);
      const [conn] = await withWorkspace(deps.db, ctx, activeSlack);
      if (!configured() || !conn?.externalTenantId) throw new AppError("conflict", "Slack is not connected to this workspace. An admin can connect it in Settings.");
      const pending: PendingInstall = { state: randomBytes(32).toString("base64url"), workspaceId: ctx.workspaceId, userId, createdAt: now(), purpose: "member" };
      const url = new URL("https://slack.com/oauth/v2/authorize");
      url.search = new URLSearchParams({ client_id: deps.clientId!, scope: "", user_scope: SLACK_USER_SCOPES.join(","), redirect_uri: deps.redirectUri, state: pending.state, team: conn.externalTenantId }).toString();
      return { url: url.href, pending };
    },

    /**
     * Exchange the code and store the token. Slack's answer decides who and where (`team` is only a hint): it must be
     * our app, the connected Slack workspace, and a person of it. A token we do not keep is not revoked at Slack: the
     * same person may have authorised another Tickzy workspace, and Slack revokes per app and person.
     */
    async complete(ctx: MemberContext, code: string): Promise<void> {
      const userId = person(ctx);
      const [conn] = await withWorkspace(deps.db, ctx, activeSlack);
      if (!configured() || !conn?.credentialsEnc) throw new MemberSlackRefused("not_connected");
      const api = deps.api!;
      const granted = await api.oauthUserAccess(code, deps.redirectUri);
      if (granted.teamId !== conn.externalTenantId || granted.appId !== (conn.settings as { app_id?: string }).app_id) throw new MemberSlackRefused("wrong_workspace");
      if (!SLACK_USER_SCOPES.every((s) => granted.scopes.includes(s))) throw new MemberSlackRefused("slack_error");
      const { bot_token } = JSON.parse(deps.vault!.open(conn.credentialsEnc, connectionContext(conn.workspaceId, conn.id))) as { bot_token: string };
      const slackUser = await api.usersInfo(bot_token, granted.userId);
      if (slackUser.teamId !== conn.externalTenantId || slackUser.isStranger || slackUser.isBot || slackUser.deleted) throw new MemberSlackRefused("wrong_workspace");
      const id = newId("memberSlackAccount");
      try {
        await withWorkspace(deps.db, ctx, async (tx) => {
          // Both may have changed while Slack answered: locked, so a disconnect or a deactivation cannot slip in between.
          const [still] = await tx.select({ status: schema.channelConnections.status }).from(schema.channelConnections).where(eq(schema.channelConnections.id, conn.id)).for("share");
          if (still?.status !== "active") throw new MemberSlackRefused("not_connected");
          const [me] = await tx.select({ role: schema.memberships.role, status: schema.memberships.status }).from(schema.memberships).where(eq(schema.memberships.userId, userId)).for("share");
          if (!me || me.status !== "active" || !can(me.role, "issues:reply")) throw new AppError("forbidden", "You cannot reply to customers in this workspace.");
          await tx.delete(schema.memberSlackAccounts).where(eq(schema.memberSlackAccounts.userId, userId));
          await tx.insert(schema.memberSlackAccounts).values({ id, workspaceId: ctx.workspaceId, userId, connectionId: conn.id, slackUserId: granted.userId, slackName: slackUser.name,
            credentialsEnc: deps.vault!.seal(JSON.stringify({ user_token: granted.accessToken }), memberSlackContext(ctx.workspaceId, id)) });
          await audit(tx, ctx.workspaceId, ctx.actor, "slack.member_connected", id, { user_id: userId, slack_user_id: granted.userId, scopes: granted.scopes });
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw new MemberSlackRefused("taken");
        throw err;
      }
    },

    /** Stop replying as yourself: the token is deleted here first, then revoked at Slack (best effort). */
    async disconnect(ctx: MemberContext): Promise<void> {
      const userId = person(ctx);
      const [row] = await withWorkspace(deps.db, ctx, async (tx) => {
        const gone = await tx.delete(schema.memberSlackAccounts).where(eq(schema.memberSlackAccounts.userId, userId)).returning();
        if (gone[0]) await audit(tx, ctx.workspaceId, ctx.actor, "slack.member_disconnected", gone[0].id, { user_id: userId, slack_user_id: gone[0].slackUserId });
        return gone;
      });
      if (!row) throw new AppError("not_found", "Your Slack account is not connected");
      if (!deps.api || !deps.vault) return;
      try {
        const { user_token } = JSON.parse(deps.vault.open(row.credentialsEnc, memberSlackContext(row.workspaceId, row.id))) as { user_token: string };
        await deps.api.authRevoke(user_token);
      } catch (err) {
        // Already revoked, or Slack unreachable: Tickzy no longer holds the token either way.
        if (!(err instanceof SlackApiError) && !(err instanceof Error && (err.name === "TimeoutError" || err.name === "TypeError"))) throw err;
      }
    },
  };
}
