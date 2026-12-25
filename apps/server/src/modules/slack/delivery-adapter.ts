import { and, eq, sql } from "drizzle-orm";
import { schema, withWorkspace, type Db } from "@tickzy/db";
import { PermanentDeliveryError, type ChannelAdapter, type DeliveryResult, type OutboundMessage } from "../messages/delivery.ts";
import { SlackApiError, type SlackApi } from "../../lib/slack-api.ts";
import { connectionContext, type Vault } from "../../lib/vault.ts";
import { forgetRefusedAccount, memberSlackToken } from "./member-account.ts";

/**
 * Slack replies (ADR-040, ADR-056): as the agent themselves when they authorised Slack (their own user token), else as
 * the Tickzy bot under the agent's name. `meta.slack_sender` records which one it was.
 */
export const MAX_SLACK_REPLY = 4000;

/** Errors retrying cannot fix, with the reason shown on the reply ("Not delivered"). */
const PERMANENT: Record<string, string> = {
  not_in_channel: "Tickzy is not in this Slack channel any more. Invite it again with /invite @Tickzy.",
  channel_not_found: "The Slack channel no longer exists or Tickzy cannot see it.",
  is_archived: "The Slack channel is archived.",
  restricted_action: "The Slack workspace does not allow Tickzy to post in this channel.",
  no_permission: "The Slack workspace does not allow Tickzy to post in this channel.",
  team_access_not_granted: "The Slack workspace does not allow Tickzy to post in this channel.",
  ekm_access_denied: "The Slack workspace's encryption keys block posting.",
  missing_scope: "The Slack app is missing a permission (chat:write / chat:write.customize). Reconnect Slack.",
  token_revoked: "Slack access was revoked. Reconnect Slack in Settings.",
  invalid_auth: "Slack access was revoked. Reconnect Slack in Settings.",
  account_inactive: "Slack access was revoked. Reconnect Slack in Settings.",
  msg_too_long: `Slack replies are limited to ${MAX_SLACK_REPLY.toLocaleString("en")} characters.`,
  no_text: "The reply is empty.",
};

/**
 * The member's token is dead (forgotten here), or Slack does not let that person post in this channel. Nothing was
 * posted, so the same reply goes out as the bot. Anything else (outage, rate limit) is ambiguous or temporary: retried.
 */
const TOKEN_DEAD = new Set(["token_revoked", "token_expired", "invalid_auth", "account_inactive", "not_authed"]);
const USER_REFUSED: Record<string, string> = {
  not_in_channel: "not_in_channel", channel_not_found: "not_in_channel",
  missing_scope: "not_allowed", no_permission: "not_allowed", restricted_action: "not_allowed", access_denied: "not_allowed", not_allowed_token_type: "not_allowed",
  team_access_not_granted: "not_allowed", org_login_required: "not_allowed", two_factor_setup_required: "not_allowed", send_on_behalf_not_allowed: "not_allowed",
};
export interface SlackSender { as: "user" | "bot"; user_id?: string; fallback?: "access_ended" | "not_in_channel" | "not_allowed" }

/** Only `&`, `<`, `>` are escaped (Slack's rule): no @channel/@everyone, forged mentions or links from agent text. */
export const escapeSlack = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const display = (s: string) => s.replace(/[\r\n]+/g, " ").trim().slice(0, 60);

export function slackDeliveryAdapter(opts: { db: Db; api: SlackApi; vault: Vault }): ChannelAdapter {
  return {
    kind: "slack",
    async deliver(msg: OutboundMessage): Promise<DeliveryResult> {
      if (msg.bodyText.length > MAX_SLACK_REPLY) throw new PermanentDeliveryError(PERMANENT.msg_too_long!);
      const prepared = await withWorkspace(opts.db, { workspaceId: msg.workspaceId }, async (tx) => {
        const [conversation] = await tx.select().from(schema.conversations).where(eq(schema.conversations.id, msg.conversationId));
        if (!conversation?.endpointId) throw new PermanentDeliveryError("This conversation has no Slack channel.");
        const [endpoint] = await tx.select().from(schema.channelEndpoints).where(eq(schema.channelEndpoints.id, conversation.endpointId));
        if (!endpoint || endpoint.kind !== "slack_channel" || endpoint.status !== "active") throw new PermanentDeliveryError("This Slack channel is no longer connected to Tickzy.");
        const [conn] = await tx.select().from(schema.channelConnections).where(eq(schema.channelConnections.id, endpoint.connectionId));
        if (!conn || conn.status !== "active" || !conn.credentialsEnc) throw new PermanentDeliveryError("Slack is disconnected. Reconnect it in Settings.");
        const [message] = await tx.select().from(schema.messages).where(eq(schema.messages.id, msg.messageId));
        const [author] = message?.authorType === "member" && message.authorId
          ? await tx.select({ name: schema.users.name, email: schema.users.email }).from(schema.users).where(eq(schema.users.id, message.authorId))
          : [];
        const [ws] = await tx.select({ name: schema.workspaces.name }).from(schema.workspaces).where(eq(schema.workspaces.id, msg.workspaceId));
        return { channel: endpoint.externalId, threadTs: conversation.externalThreadKey, conn, memberId: message?.authorType === "member" ? message.authorId : null, who: author?.name || author?.email?.split("@")[0] || "Support", workspace: ws?.name ?? "" };
      });
      const post = { channel: prepared.channel, text: escapeSlack(msg.bodyText), thread_ts: prepared.threadTs ?? undefined };
      let fallback: SlackSender["fallback"];
      if (prepared.memberId) {
        const ctx = { workspaceId: msg.workspaceId, userId: prepared.memberId };
        // Runs as the author: RLS lets this load the author's own token and nobody else's.
        const own = await withWorkspace(opts.db, ctx, async (tx) => {
          const t = await memberSlackToken(tx, opts.vault, prepared.conn.id);
          // Marked before posting: Slack may echo the reply before we stored its id (events-channel `beingPosted`).
          if (t) await tx.update(schema.messages).set({ meta: sql`${schema.messages.meta} || ${JSON.stringify({ slack_sender: { as: "user", user_id: t.slackUserId } })}::jsonb` })
            .where(and(eq(schema.messages.id, msg.messageId), eq(schema.messages.deliveryState, "pending")));
          return t;
        });
        if (own) {
          try {
            const posted = await opts.api.postMessage(own.token, post);
            return { externalId: `${posted.channel}:${posted.ts}`, meta: { slack_sender: { as: "user", user_id: own.slackUserId } satisfies SlackSender } };
          } catch (err) {
            if (!(err instanceof SlackApiError)) throw err;
            if (TOKEN_DEAD.has(err.error)) {
              await forgetRefusedAccount(opts.db, ctx, own.accountId, err.error);
              fallback = "access_ended";
            } else if (USER_REFUSED[err.error]) fallback = USER_REFUSED[err.error] as SlackSender["fallback"];
            else if (PERMANENT[err.error]) throw new PermanentDeliveryError(PERMANENT[err.error]!);
            else throw err;
          }
        }
      }
      const { bot_token: token } = JSON.parse(opts.vault.open(prepared.conn.credentialsEnc!, connectionContext(prepared.conn.workspaceId, prepared.conn.id))) as { bot_token: string };
      try {
        const posted = await opts.api.postMessage(token, {
          ...post,
          username: prepared.workspace ? `${display(prepared.who)} (${display(prepared.workspace)})` : display(prepared.who),
        });
        return { externalId: `${posted.channel}:${posted.ts}`, meta: { slack_sender: { as: "bot", ...(fallback ? { fallback } : {}) } satisfies SlackSender } };
      } catch (err) {
        if (err instanceof SlackApiError && PERMANENT[err.error]) throw new PermanentDeliveryError(PERMANENT[err.error]!);
        throw err; // rate limits, outages: the queue retries with backoff
      }
    },
  };
}
