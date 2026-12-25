import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { AppError, newId } from "@tickzy/shared";
import { schema, withWorkspace, type Db, type Tx } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";
import { isUniqueViolation } from "../../lib/pg-errors.ts";
import { SLACK_BOT_SCOPES, SlackApiError, type SlackApi, type SlackChannel } from "../../lib/slack-api.ts";
import { connectionContext, type Vault } from "../../lib/vault.ts";
import { eraseSlackConnection, pendingErasures, revokeSlackConnection } from "./erasure.ts";

/**
 * Slack connection of a workspace (T-304a, ADR-038; threat model §6.2). One Slack workspace per Tickzy workspace and
 * vice versa (routing by team id). The bot token lives only in the vault; the API returns non-secret facts only.
 */
export const ENDPOINT_TYPES = ["customer", "community", "internal", "triage"] as const;
/** Ingestion modes offered (ADR-042); "ai" exists in the schema but is refused until M5. */
export const INGESTION_MODES = ["thread", "time", "emoji"] as const;
export type IngestionMode = (typeof INGESTION_MODES)[number];
const EMOJI_RE = /^[a-z0-9_+'-]{1,60}$/;
export type EndpointType = (typeof ENDPOINT_TYPES)[number];
export interface SlackChannelDto {
  slack_channel_id: string; name: string; is_private: boolean; is_member: boolean; is_ext_shared: boolean;
  endpoint: { id: string; endpoint_type: EndpointType; default_account_id: string | null; status: "active" | "disabled";
    ingestion_mode: IngestionMode; emoji: string; emoji_customers: boolean } | null;
}
export interface ChannelConfig {
  slack_channel_id: string; enabled: boolean; endpoint_type?: EndpointType | undefined; default_account_id?: string | null | undefined;
  ingestion_mode?: IngestionMode | undefined; emoji?: string | undefined; emoji_customers?: boolean | undefined;
}
const MAX_PAGES = 20; // 20 × 200 channels; Tier-2 method

/** Where the browser goes after Slack's redirect: a fixed page, never a URL (no open redirect). */
export const INSTALL_RETURN = ["settings", "setup"] as const;
export type InstallReturn = (typeof INSTALL_RETURN)[number];
export interface PendingInstall { state: string; workspaceId: string; userId: string; createdAt: number; returnTo?: InstallReturn;
  /** "member": one member authorising their own account (ADR-056), not an install. */
  purpose?: "member" }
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

  async function connectionWithToken(ctx: MemberContext) {
    const { api, vault } = ready();
    const conn = await withWorkspace(deps.db, ctx, activeSlack);
    if (!conn || !conn.credentialsEnc) throw new AppError("conflict", "Slack is not connected.");
    const { bot_token } = JSON.parse(vault.open(conn.credentialsEnc, connectionContext(conn.workspaceId, conn.id))) as { bot_token: string };
    return { conn, token: bot_token, api };
  }
  async function allChannels(token: string): Promise<{ channels: SlackChannel[]; truncated: boolean }> {
    const channels: SlackChannel[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      let res;
      try {
        res = await deps.api!.conversationsList(token, cursor);
      } catch (err) {
        if (err instanceof SlackApiError && err.error === "ratelimited") throw new AppError("rate_limited", `Slack is limiting requests; try again in ${err.retryAfterSeconds ?? 30} seconds.`);
        if (err instanceof SlackApiError && (err.error === "invalid_auth" || err.error === "token_revoked" || err.error === "account_inactive")) {
          throw new AppError("conflict", "Slack no longer accepts this connection (the app was removed or its access revoked). Disconnect and connect again.");
        }
        throw err;
      }
      channels.push(...res.channels.filter((c) => !c.isArchived));
      if (!res.nextCursor) return { channels, truncated: false };
      cursor = res.nextCursor;
    }
    return { channels, truncated: true };
  }

  return {
    configured,

    status: (ctx: MemberContext) => withWorkspace(deps.db, ctx, async (tx) => {
      const c = await activeSlack(tx);
      const pending = (await pendingErasures(tx)).map((p) => ({ id: p.id, team_name: String((p.settings as Settings).team_name ?? ""), revoked_at: p.revokedAt?.toISOString() ?? null,
        erase_after: p.eraseAfter?.toISOString() ?? null }));
      return { configured: configured(), connection: c ? toDto(c) : null, pending_erasure: pending };
    }),

    /** Step 1: the Slack authorize URL plus the pending-install record the route stores in a cookie. */
    startInstall(ctx: MemberContext, returnTo: InstallReturn = "settings"): { url: string; pending: PendingInstall } {
      ready();
      if (!ctx.userId) throw new AppError("forbidden", "Connecting Slack needs a signed-in admin (not an API token).");
      const pending: PendingInstall = { state: randomBytes(32).toString("base64url"), workspaceId: ctx.workspaceId, userId: ctx.userId, createdAt: now(), returnTo };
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
          const active = await activeSlack(tx);
          if (active && active.externalTenantId !== result.team.id) {
            throw new AppError("conflict", "This workspace is already connected to another Slack workspace; disconnect it first.");
          }
          // Reconnecting the same Slack workspace before its data is erased continues that connection and stops the clock (ADR-044).
          const existing = active ?? (await pendingErasures(tx)).find((c) => c.externalTenantId === result.team.id) ?? null;
          const id = existing?.id ?? newId("channelConnection");
          const credentialsEnc = vault.seal(JSON.stringify({ bot_token: result.accessToken }), connectionContext(ctx.workspaceId, id));
          const [row] = existing
            ? await tx.update(schema.channelConnections).set({ credentialsEnc, settings, status: "active", revokedAt: null, eraseAfter: null, updatedAt: new Date() })
              .where(eq(schema.channelConnections.id, id)).returning()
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

    /** Channels the bot can see in Slack, with how each is configured here (T-304b). */
    async listChannels(ctx: MemberContext): Promise<{ data: SlackChannelDto[]; truncated: boolean }> {
      const { conn, token } = await connectionWithToken(ctx);
      const { channels, truncated } = await allChannels(token);
      const endpoints = await withWorkspace(deps.db, ctx, (tx) => tx.select().from(schema.channelEndpoints)
        .where(and(eq(schema.channelEndpoints.connectionId, conn.id), eq(schema.channelEndpoints.kind, "slack_channel"))));
      const byId = new Map(endpoints.map((e) => [e.externalId, e]));
      const data = channels.map((c): SlackChannelDto => {
        const e = byId.get(c.id);
        return { slack_channel_id: c.id, name: c.name, is_private: c.isPrivate, is_member: c.isMember, is_ext_shared: c.isExtShared,
          endpoint: e ? { id: e.id, endpoint_type: e.endpointType, default_account_id: e.defaultAccountId, status: e.status,
            ingestion_mode: e.ingestionMode === "ai" ? "thread" : e.ingestionMode, emoji: (e.settings as { emoji?: string }).emoji ?? "ticket",
            emoji_customers: (e.settings as { emoji_customers?: boolean }).emoji_customers === true } : null };
      }).sort((a, b) => Number(!!b.endpoint && b.endpoint.status === "active") - Number(!!a.endpoint && a.endpoint.status === "active") || a.name.localeCompare(b.name));
      return { data, truncated };
    },

    /**
     * Enable/disable channels and set their type/account in bulk. Only channels Slack currently lists for this
     * installation are accepted (names come from Slack, never the client); a channel shared with another
     * organisation can never be internal or triage (internal notes must not reach customers — threat model §6.2).
     */
    async configureChannels(ctx: MemberContext, items: ChannelConfig[]): Promise<{ data: SlackChannelDto[]; truncated: boolean }> {
      const { conn, token } = await connectionWithToken(ctx);
      const { channels } = await allChannels(token);
      const known = new Map(channels.map((c) => [c.id, c]));
      const details: { path: string; issue: string }[] = [];
      items.forEach((it, i) => {
        const c = known.get(it.slack_channel_id);
        if (!c) details.push({ path: `channels.${i}.slack_channel_id`, issue: "not found in Slack" });
        else if (it.enabled && c.isExtShared && (it.endpoint_type === "internal" || it.endpoint_type === "triage")) details.push({ path: `channels.${i}.endpoint_type`, issue: "shared channels cannot be internal" });
        if (it.emoji !== undefined && !EMOJI_RE.test(it.emoji.replace(/^:|:$/g, ""))) details.push({ path: `channels.${i}.emoji`, issue: "an emoji name like ticket or eyes" });
      });
      if (details.length) throw new AppError("validation_failed", details.some((d) => d.issue.startsWith("shared")) ? "A channel shared with another organisation cannot be internal or triage." : "Unknown Slack channel", details);
      await withWorkspace(deps.db, ctx, async (tx) => {
        const accountIds = [...new Set(items.map((it) => it.default_account_id).filter((a): a is string => !!a))];
        if (accountIds.length) {
          const found = await tx.select({ id: schema.accounts.id }).from(schema.accounts).where(inArray(schema.accounts.id, accountIds));
          if (found.length !== accountIds.length) throw new AppError("validation_failed", "Unknown account", [{ path: "channels", issue: "account not found" }]);
        }
        const existing = await tx.select().from(schema.channelEndpoints).where(and(eq(schema.channelEndpoints.connectionId, conn.id), eq(schema.channelEndpoints.kind, "slack_channel")));
        const byId = new Map(existing.map((e) => [e.externalId, e]));
        const changes: Record<string, unknown>[] = [];
        for (const it of items) {
          const c = known.get(it.slack_channel_id)!;
          const e = byId.get(c.id);
          const type = it.endpoint_type ?? e?.endpointType ?? (c.isExtShared ? "customer" : "internal");
          const account = it.default_account_id !== undefined ? it.default_account_id : e?.defaultAccountId ?? null;
          const mode = it.ingestion_mode ?? (e?.ingestionMode === "ai" ? "thread" : e?.ingestionMode) ?? "thread";
          const settings = { ...((e?.settings as Record<string, unknown>) ?? {}),
            ...(it.emoji !== undefined ? { emoji: it.emoji.replace(/^:|:$/g, "") } : {}), ...(it.emoji_customers !== undefined ? { emoji_customers: it.emoji_customers } : {}) };
          if (e) {
            await tx.update(schema.channelEndpoints).set({ name: c.name, endpointType: type, defaultAccountId: type === "customer" ? account : null, status: it.enabled ? "active" : "disabled",
              ingestionMode: mode, settings, updatedAt: new Date() })
              .where(eq(schema.channelEndpoints.id, e.id));
          } else if (it.enabled) {
            await tx.insert(schema.channelEndpoints).values({ id: newId("channelEndpoint"), workspaceId: ctx.workspaceId, connectionId: conn.id, kind: "slack_channel", externalId: c.id, name: c.name,
              endpointType: type, defaultAccountId: type === "customer" ? account : null, ingestionMode: mode, settings });
          } else continue;
          changes.push({ channel: c.id, name: c.name, enabled: it.enabled, type, mode });
        }
        if (changes.length) await audit(tx, ctx, "slack.channels_updated", conn.id, { changes });
      });
      return this.listChannels(ctx);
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
        await revokeSlackConnection(tx, conn.id); // token gone, channels off, 30-day erasure clock (ADR-044)
        await audit(tx, ctx, "slack.disconnected", conn.id, { team_id: conn.externalTenantId });
      });
    },

    /** Erase now (ADR-044): an admin need not wait for the 30 days. Only revoked, not yet erased connections. */
    async eraseNow(ctx: MemberContext, connectionId: string) {
      return withWorkspace(deps.db, ctx, async (tx) => {
        const r = await eraseSlackConnection(tx, ctx.workspaceId, connectionId, ctx.actor);
        if (!r) throw new AppError("not_found", "No Slack data is waiting to be erased for that connection.");
        return r;
      });
    },
  };
}
