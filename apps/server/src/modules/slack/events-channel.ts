import { createHmac, timingSafeEqual } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { newId } from "@tickzy/shared";
import { schema, type Tx } from "@tickzy/db";
import type { MessageDoc } from "@tickzy/shared/message-ast";
import type { InboundChannel, StoredInboundEvent } from "../ingest/channel.ts";
import { recordInboundMessage } from "../messages/inbound.ts";
import { applyMessageToIssue, lockCurrentIssue, recordEvent } from "../issues/domain.ts";
import { addEmailIdentity, linkIdentityToEmailContact, normalizeIdentityKey } from "../customers/resolution.ts";
import { SlackApiError, type SlackApi, type SlackUser } from "../../lib/slack-api.ts";
import { connectionContext, type Vault } from "../../lib/vault.ts";
import { MAX_SLACK_TEXT, mentionedUsers, slackToPlain } from "./text.ts";
import { formattedSlack, slackLabels, trimRichText, type RichBlock } from "./rich-text.ts";
import { joinsGroup, tsSeconds } from "./segment.ts";
import { forgetMemberSlackAccounts, revokeSlackConnection } from "./erasure.ts";
import { forgetAiAnswers } from "../ai/answers.ts";
import { filesText, recordSlackFiles, removeDeletedFiles, removeMessageFiles, trimFiles, type SlackFileRef } from "./files.ts";

/**
 * Slack Events API (T-305a, ADR-039; threat model §6.2). Verify → parse → route by the receiving installation →
 * process in the worker: customer/community channels only, thread mode, bots ignored, external users are customers,
 * our own team's messages in an issue thread are team replies, edits/deletes honoured, uninstall revokes.
 */
export interface SlackEventsOptions { signingSecret: string; api: SlackApi; vault: Vault; now?: () => number; userCacheMs?: number;
  /** Object storage exists: files are imported by the worker (ADR-036); otherwise recorded as not stored. */
  storage?: boolean }

interface SlackMessage {
  type?: string; subtype?: string; channel?: string; user?: string; text?: string; ts?: string; thread_ts?: string; bot_id?: string; app_id?: string;
  deleted_ts?: string; files?: SlackFileRef[];
  /** Slack's `blocks` as received; only `rich` (trimmed rich text, T-305b-2) is stored. */
  blocks?: unknown; rich?: RichBlock[];
  message?: { user?: string; text?: string; ts?: string; thread_ts?: string; bot_id?: string; app_id?: string; edited?: { user?: string; ts?: string }; files?: SlackFileRef[]; blocks?: unknown; rich?: RichBlock[] };
  tokens?: { bot?: string[]; oauth?: string[] };
  /** reaction_added (emoji mode, ADR-042). */
  reaction?: string; item?: { type?: string; channel?: string; ts?: string };
}
interface StoredSlackEvent { api_app_id?: string; team_id?: string; event_id?: string; event_time?: number; event?: SlackMessage }

const HANDLED = new Set([undefined, "thread_broadcast", "file_share", "message_changed", "message_deleted"]);
const userIds = (v: unknown) => (Array.isArray(v) ? v.filter((u): u is string => typeof u === "string" && /^[A-Z0-9]{2,40}$/.test(u)).slice(0, 200) : []);
const TS_RE = /^\d{1,12}\.\d{1,9}$/;

export function slackEventsChannel(opts: SlackEventsOptions): InboundChannel {
  const now = opts.now ?? Date.now;
  const cacheMs = opts.userCacheMs ?? 10 * 60_000;
  const users = new Map<string, { at: number; user: SlackUser }>();

  async function lookup(token: string, team: string, userId: string): Promise<SlackUser> {
    const key = `${team}:${userId}`;
    const hit = users.get(key);
    if (hit && now() - hit.at < cacheMs) return hit.user;
    const user = await opts.api.usersInfo(token, userId);
    if (users.size > 5000) users.clear();
    users.set(key, { at: now(), user });
    return user;
  }

  return {
    kind: "slack",
    maxBodyBytes: 1024 * 1024,

    verify({ raw, headers, now: at }) {
      const ts = Number(headers["x-slack-request-timestamp"]);
      const sig = String(headers["x-slack-signature"] ?? "");
      if (!Number.isInteger(ts) || Math.abs(at / 1000 - ts) > 300 || !sig.startsWith("v0=")) return false;
      const expected = Buffer.from(`v0=${createHmac("sha256", opts.signingSecret).update(`v0:${ts}:`).update(raw).digest("hex")}`);
      const given = Buffer.from(sig);
      return given.length === expected.length && timingSafeEqual(given, expected);
    },

    parse({ raw }) {
      const p = JSON.parse(raw.toString("utf8")) as { type?: string; challenge?: unknown; event_id?: unknown; event_time?: unknown; team_id?: unknown; api_app_id?: unknown;
        authorizations?: { team_id?: unknown }[]; event?: SlackMessage };
      if (p.type === "url_verification" && typeof p.challenge === "string") return { kind: "respond", status: 200, body: { challenge: p.challenge.slice(0, 500) } };
      if (p.type !== "event_callback" || typeof p.event_id !== "string" || !p.event) return { kind: "ignore", reason: `type ${String(p.type)}` };
      const team = typeof p.authorizations?.[0]?.team_id === "string" ? p.authorizations[0].team_id : p.team_id;
      if (typeof team !== "string" || !team) throw new Error("no team");
      const e = p.event;
      if (e.type !== "message" && e.type !== "app_uninstalled" && e.type !== "tokens_revoked" && e.type !== "reaction_added") return { kind: "ignore", reason: `event ${String(e.type)}` };
      // Keep only what processing uses: rich text trimmed to what we render (T-305b-2), file ids without URLs.
      const text = (s: unknown) => (typeof s === "string" ? s.slice(0, MAX_SLACK_TEXT) : undefined);
      const event: SlackMessage = {
        type: e.type, subtype: e.subtype, channel: e.channel, user: e.user, text: text(e.text), rich: trimRichText(e.blocks), ts: e.ts, thread_ts: e.thread_ts, bot_id: e.bot_id, app_id: e.app_id, deleted_ts: e.deleted_ts,
        files: trimFiles(e.files),
        message: e.message ? { user: e.message.user, text: text(e.message.text), rich: trimRichText(e.message.blocks), ts: e.message.ts, thread_ts: e.message.thread_ts, bot_id: e.message.bot_id, app_id: e.message.app_id, edited: e.message.edited, files: trimFiles(e.message.files) } : undefined,
        tokens: e.tokens ? { bot: userIds(e.tokens.bot), oauth: userIds(e.tokens.oauth) } : undefined,
        reaction: typeof e.reaction === "string" ? e.reaction.slice(0, 100) : undefined,
        item: e.item ? { type: e.item.type, channel: e.item.channel, ts: e.item.ts } : undefined,
      };
      return { kind: "event", eventId: p.event_id.slice(0, 200), route: { by: "connection", externalTenantId: team }, payload: { api_app_id: p.api_app_id, team_id: team, event_id: p.event_id, event_time: typeof p.event_time === "number" ? p.event_time : undefined, event } };
    },

    async process(tx: Tx, ev: StoredInboundEvent) {
      const p = ev.payload as StoredSlackEvent;
      const e = p.event ?? {};
      if (!ev.connectionId) return "ignored";
      const [conn] = await tx.select().from(schema.channelConnections).where(eq(schema.channelConnections.id, ev.connectionId));
      if (!conn || conn.status !== "active" || !conn.credentialsEnc) return "ignored";
      // Only our own app's events count (team_id + api_app_id → installation, threat model §6.2).
      if ((conn.settings as { app_id?: string }).app_id !== p.api_app_id) return "ignored";

      if (e.type === "app_uninstalled" || (e.type === "tokens_revoked" && (e.tokens?.bot?.length ?? 0) > 0)) {
        await revokeSlackConnection(tx, conn.id); // token gone, channels off, 30-day erasure clock (ADR-044)
        await tx.insert(schema.auditLog).values({ id: newId("auditLog"), workspaceId: ev.workspaceId, actorType: "system", actorId: null, action: "slack.disconnected", targetType: "channel_connection", targetId: conn.id, metadata: { reason: e.type } });
        return "processed";
      }
      // Members removed the app from their own Slack account: forget their tokens (ADR-056). Without the event's time a
      // newer authorisation could not be told apart, so nothing is forgotten (a dead token is dropped at the next reply).
      if (e.type === "tokens_revoked") {
        if (!e.tokens?.oauth?.length || !p.event_time) return "ignored";
        const gone = await forgetMemberSlackAccounts(tx, conn.id, { slackUserIds: e.tokens.oauth, before: new Date(p.event_time * 1000) });
        for (const g of gone) {
          await tx.insert(schema.auditLog).values({ id: newId("auditLog"), workspaceId: ev.workspaceId, actorType: "system", actorId: null, action: "slack.member_disconnected", targetType: "channel_connection", targetId: conn.id,
            metadata: { user_id: g.userId, slack_user_id: g.slackUserId, reason: e.type } });
        }
        return gone.length ? "processed" : "ignored";
      }
      const storage = opts.storage ?? false;
      const tokenOf = () => (JSON.parse(opts.vault.open(conn.credentialsEnc!, connectionContext(conn.workspaceId, conn.id))) as { bot_token: string }).bot_token;
      const endpointFor = async (channel: string) => (await tx.select().from(schema.channelEndpoints).where(and(eq(schema.channelEndpoints.connectionId, conn.id),
        eq(schema.channelEndpoints.kind, "slack_channel"), eq(schema.channelEndpoints.externalId, channel), eq(schema.channelEndpoints.status, "active"))))[0];
      const authorOf = async (token: string, userId: string): Promise<SlackUser | null> => {
        try {
          const u = await lookup(token, conn.externalTenantId ?? "", userId);
          return u.isBot ? null : u;
        } catch (err) {
          if (err instanceof SlackApiError && (err.error === "user_not_found" || err.error === "user_not_visible")) return null;
          throw err; // rate limits / outages: the queue retries the event
        }
      };
      const isExternal = (u: SlackUser) => u.isStranger || u.teamId !== conn.externalTenantId;

      // Emoji mode (ADR-042): a reaction ingests the reacted customer message, from the event stored when it arrived.
      if (e.type === "reaction_added") {
        if (e.item?.type !== "message" || !e.item.channel || !e.item.ts || !e.user) return "ignored";
        const endpoint = await endpointFor(e.item.channel);
        if (!endpoint || endpoint.ingestionMode !== "emoji" || (endpoint.endpointType !== "customer" && endpoint.endpointType !== "community")) return "ignored";
        const settings = endpoint.settings as { emoji?: string; emoji_customers?: boolean };
        if ((e.reaction ?? "").split("::")[0] !== (settings.emoji ?? "ticket")) return "ignored";
        const token = tokenOf();
        const reactor = await authorOf(token, e.user);
        if (!reactor || (isExternal(reactor) && !settings.emoji_customers)) return "ignored";
        const externalId = `${e.item.channel}:${e.item.ts}`;
        const [done] = await tx.select({ id: schema.messages.id }).from(schema.messages).where(and(eq(schema.messages.source, "slack"), eq(schema.messages.externalId, externalId)));
        if (done) return "ignored";
        const [stored] = await tx.select({ payload: schema.inboundEvents.payload }).from(schema.inboundEvents).where(and(eq(schema.inboundEvents.channel, "slack"),
          sql`${schema.inboundEvents.payload}->'event'->>'channel' = ${e.item.channel}`, sql`${schema.inboundEvents.payload}->'event'->>'ts' = ${e.item.ts}`,
          sql`${schema.inboundEvents.payload}->'event'->>'type' = 'message'`)).limit(1);
        const original = (stored?.payload as StoredSlackEvent | undefined)?.event;
        if (!original || !HANDLED.has(original.subtype) || original.bot_id || original.app_id || !original.user) return "ignored";
        const author = await authorOf(token, original.user);
        if (!author || !isExternal(author)) return "ignored"; // only customer messages become issues
        return ingestCustomer(tx, ev.workspaceId, { endpoint, storage, e: original, author, lookupName: (id) => lookup(token, conn.externalTenantId ?? "", id) });
      }

      if (e.type !== "message" || !HANDLED.has(e.subtype) || !e.channel) return "ignored";
      const endpoint = await endpointFor(e.channel);
      if (!endpoint || endpoint.endpointType === "internal") return "ignored";
      const triage = endpoint.endpointType === "triage";
      // Triage channels: only replies inside a Tickzy triage thread (or edits/deletes of them) matter (ADR-041).
      const editOrDelete = e.subtype === "message_changed" || e.subtype === "message_deleted";
      if (triage && !editOrDelete && !(e.thread_ts && e.ts && e.thread_ts !== e.ts)) return "ignored";

      if (e.subtype === "message_deleted") return deleteMessage(tx, ev.workspaceId, e.channel, e.deleted_ts);
      if (e.subtype === "message_changed") {
        if (!e.message?.ts) return "ignored";
        // Bots' and apps' messages are not ours to follow — except a reply an agent posted as themselves through Tickzy.
        if ((e.message.bot_id || e.message.app_id) && !(await postedAsUser(tx, e.channel, e.message.ts, e.message.user))) return "ignored";
        const token = tokenOf();
        return editMessage(tx, ev.workspaceId, e.channel, e.message, (id) => lookup(token, conn.externalTenantId ?? "", id));
      }

      // Loop guard: bots and apps (including our own replies) never become messages.
      if (e.bot_id || e.app_id || !e.user || !e.ts || !TS_RE.test(e.ts)) return "ignored";
      const token = tokenOf();
      const author = await authorOf(token, e.user);
      if (!author) return "ignored";
      const external = isExternal(author);
      const isReply = !!(e.thread_ts && TS_RE.test(e.thread_ts) && e.thread_ts !== e.ts);
      // Emoji mode: a new top-level customer message waits for a reaction (its event stays stored).
      if (external && !triage && endpoint.ingestionMode === "emoji" && !isReply) return "ignored";
      const prepared = await prepareBody(e, (id) => lookup(token, conn.externalTenantId ?? "", id));
      if (!prepared) return "ignored";
      const externalId = `${e.channel}:${e.ts}`;
      if (triage) {
        // A customer can never write an internal note, even if the channel became shared later.
        if (external) return "ignored";
        return recordTriageNote(tx, ev.workspaceId, { endpointId: endpoint.id, threadTs: e.thread_ts!, externalId, body: prepared.body, bodyAst: prepared.bodyAst, author, meta: prepared.meta(author), connectionId: conn.id, files: e.files, storage });
      }
      if (external) return ingestCustomer(tx, ev.workspaceId, { endpoint, storage, e, author, lookupName: (id) => lookup(token, conn.externalTenantId ?? "", id) });
      return recordTeamReply(tx, ev.workspaceId, { endpointId: endpoint.id, channel: e.channel, parentTs: isReply ? e.thread_ts! : null, externalId, body: prepared.body, bodyAst: prepared.bodyAst, author, meta: prepared.meta(author), connectionId: conn.id, files: e.files, storage });
    },
  };
}

type Endpoint = typeof schema.channelEndpoints.$inferSelect;

/** Plain text (mentions resolved) and, when it adds formatting, the formatted tree (ADR-035) of a Slack message. */
async function renderText(text: string, rich: RichBlock[] | undefined, lookupName: (id: string) => Promise<SlackUser>) {
  const names = new Map<string, string>();
  const ids = new Set(mentionedUsers(text));
  for (const b of rich ?? []) for (const i of [...(b.elements ?? []), ...(b.items ?? []).flat()]) if (i.type === "user" && ids.size < 20) ids.add(i.id!);
  for (const id of ids) {
    try { names.set(id, (await lookupName(id)).name); } catch { /* keep the id */ }
  }
  const body = slackToPlain(text, (id) => names.get(id));
  const labels = slackLabels(text);
  return { body, bodyAst: body ? formattedSlack(rich, body, { user: (id) => names.get(id), label: (id) => labels.get(id) }) : null };
}

/** Text (+ file names when there is no text) and the channel facts shown with a Slack message. */
async function prepareBody(e: SlackMessage, lookupName: (id: string) => Promise<SlackUser>) {
  const rendered = await renderText(e.text ?? "", e.rich, lookupName);
  let body = rendered.body;
  if (!body && e.files?.length) body = filesText(e.files);
  if (!body) return null;
  return {
    body, bodyAst: rendered.bodyAst,
    // The Slack thread it belongs to (its own ts when it starts one): splitting an issue moves whole threads (ADR-054).
    meta: (author: SlackUser) => ({ slack_user_name: author.name, ...(e.ts ? { slack_thread_ts: e.thread_ts && TS_RE.test(e.thread_ts) ? e.thread_ts : e.ts } : {}) }),
  };
}

/** The conversation of the Slack message a reply answers (by that message's id), if it was ingested. */
async function parentConversation(tx: Tx, channel: string, parentTs: string): Promise<string | null> {
  const [m] = await tx.select({ conversationId: schema.messages.conversationId }).from(schema.messages)
    .where(and(eq(schema.messages.source, "slack"), eq(schema.messages.externalId, `${channel}:${parentTs}`)))
    // Waits for a split that is moving this thread (ADR-054), then reads where it went; blocks one until we commit.
    .for("share");
  return m?.conversationId ?? null;
}

/** Time mode (ADR-042): the channel's latest conversation, if this message belongs to it. */
async function timeGroup(tx: Tx, endpointId: string, slackKey: string, ts: string): Promise<string | undefined> {
  const [conv] = await tx.select({ id: schema.conversations.id }).from(schema.conversations)
    .where(and(eq(schema.conversations.channelKind, "slack"), eq(schema.conversations.endpointId, endpointId)))
    .orderBy(sql`${schema.conversations.lastMessageAt} DESC NULLS LAST`).limit(1);
  if (!conv) return undefined;
  const [last] = await tx.select().from(schema.messages)
    .where(and(eq(schema.messages.conversationId, conv.id), eq(schema.messages.visibility, "public"), isNull(schema.messages.deletedAt)))
    .orderBy(desc(schema.messages.createdAt)).limit(1);
  if (!last) return undefined;
  const [me] = await tx.select({ contactId: schema.contactIdentities.contactId }).from(schema.contactIdentities)
    .where(and(eq(schema.contactIdentities.kind, "slack"), eq(schema.contactIdentities.externalKey, slackKey)));
  const at = tsSeconds(last.externalId?.split(":")[1]) ?? Math.floor(last.createdAt.getTime() / 1000);
  return joinsGroup({ fromTeam: last.direction === "out", sameSender: !!me && last.authorId === me.contactId, atSeconds: at }, tsSeconds(ts) ?? at) ? conv.id : undefined;
}

/** A customer's message → the right conversation for the channel's mode (ADR-039/042) → recordInboundMessage. */
async function ingestCustomer(tx: Tx, workspaceId: string, m: { endpoint: Endpoint; storage: boolean; e: SlackMessage; author: SlackUser; lookupName: (id: string) => Promise<SlackUser> }) {
  const { e, author, endpoint } = m;
  if (!e.channel || !e.ts) return "ignored" as const;
  const prepared = await prepareBody(e, m.lookupName);
  if (!prepared) return "ignored" as const;
  const slackKey = normalizeIdentityKey("slack", `${author.teamId}:${author.id}`);
  const isReply = !!(e.thread_ts && TS_RE.test(e.thread_ts) && e.thread_ts !== e.ts);
  let threadKey = e.ts;
  let conversationId: string | undefined;
  if (isReply) {
    // A reply always attaches to the conversation of the message it answers.
    conversationId = (await parentConversation(tx, e.channel, e.thread_ts!)) ?? undefined;
    if (!conversationId && endpoint.ingestionMode === "emoji") return "ignored" as const; // its parent was never ingested
    if (!conversationId) threadKey = e.thread_ts!;
  } else if (endpoint.ingestionMode === "time") {
    conversationId = await timeGroup(tx, endpoint.id, slackKey, e.ts);
  }
  if (author.email) await linkIdentityToEmailContact(tx, workspaceId, "slack", slackKey, author.email);
  const recorded = await recordInboundMessage(tx, workspaceId, {
    channel: "slack", threadKey, conversationId, endpointId: endpoint.id, externalId: `${e.channel}:${e.ts}`, sender: { kind: "slack", key: slackKey, name: author.name },
    body: prepared.body, bodyAst: prepared.bodyAst, endpointDefaultAccountId: endpoint.defaultAccountId, meta: prepared.meta(author),
  });
  if (!recorded.duplicate) await recordSlackFiles(tx, workspaceId, { connectionId: endpoint.connectionId!, messageId: recorded.messageId, files: e.files, storage: m.storage });
  if (author.email) await addEmailIdentity(tx, workspaceId, "slack", slackKey, author.email);
  return "processed" as const;
}

/** Messages of a Slack channel: read from Slack, or written in Tickzy (app or API) and posted there. */
const SLACK_ROW_SOURCES = ["slack", "ui", "api"] as const;
async function slackRow(tx: Tx, channel: string, ts: string | undefined) {
  if (!ts) return undefined;
  const [row] = await tx.select().from(schema.messages).where(and(inArray(schema.messages.source, [...SLACK_ROW_SOURCES]), eq(schema.messages.externalId, `${channel}:${ts}`)));
  return row;
}
const senderOf = (meta: Record<string, unknown>) => (meta.slack_sender ?? {}) as { as?: string; user_id?: string };
/** Whether this Slack message is a reply Tickzy posted with that person's own token (ADR-056). */
async function postedAsUser(tx: Tx, channel: string, ts: string, slackUserId: string | undefined): Promise<boolean> {
  const sender = senderOf((await slackRow(tx, channel, ts))?.meta ?? {});
  return !!slackUserId && sender.as === "user" && sender.user_id === slackUserId;
}
/** A reply of this conversation is being posted as this Slack user right now; its Slack id is not stored yet. */
async function beingPosted(tx: Tx, conversationId: string, slackUserId: string): Promise<boolean> {
  const [m] = await tx.select({ id: schema.messages.id }).from(schema.messages).where(and(eq(schema.messages.conversationId, conversationId), eq(schema.messages.deliveryState, "pending"),
    sql`${schema.messages.meta} -> 'slack_sender' ->> 'user_id' = ${slackUserId}`)).limit(1);
  return !!m;
}

/** A teammate answered in Slack, in a thread that already has an issue: the team's public reply (already delivered). */
async function recordTeamReply(tx: Tx, workspaceId: string, m: { endpointId: string; channel: string; parentTs: string | null; externalId: string; body: string; bodyAst: MessageDoc | null; author: SlackUser; meta: Record<string, unknown>; connectionId: string; files: SlackFileRef[] | undefined; storage: boolean }) {
  // Only a reply in the thread of an ingested message counts; top-level team chatter is not a customer request.
  const conversationId = m.parentTs ? await parentConversation(tx, m.channel, m.parentTs) : null;
  const [conversation] = conversationId ? await tx.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId)) : [];
  if (!conversation) return "ignored" as const;
  // Slack's echo of a reply posted as this person (ADR-056). In this order: a reply still being posted is retried
  // (its marker is set before it is posted), one already posted is found by its id.
  if (await beingPosted(tx, conversation.id, m.author.id)) throw new Error("a reply by this person is being posted; retry once its Slack id is known");
  if (await slackRow(tx, m.channel, m.externalId.slice(m.channel.length + 1))) return "ignored" as const;
  const [latest] = await tx.select({ issueId: schema.messages.issueId }).from(schema.messages)
    .where(and(eq(schema.messages.conversationId, conversation.id), isNotNull(schema.messages.issueId))).orderBy(desc(schema.messages.createdAt)).limit(1);
  if (!latest?.issueId) return "ignored" as const;
  const { id: issueId } = await lockCurrentIssue(tx, latest.issueId);
  const [member] = m.author.email
    ? await tx.select({ id: schema.users.id }).from(schema.users).innerJoin(schema.memberships, eq(schema.memberships.userId, schema.users.id))
      .where(and(sql`lower(${schema.users.email}) = ${m.author.email}`, eq(schema.memberships.status, "active"))).limit(1)
    : [];
  const id = newId("message");
  const now = new Date();
  await tx.insert(schema.messages).values({
    id, workspaceId, conversationId: conversation.id, issueId, direction: "out", visibility: "public",
    authorType: member ? "member" : "system", authorId: member?.id ?? null, bodyText: m.body, bodyAst: m.bodyAst, source: "slack", externalId: m.externalId,
    deliveryState: "sent", createdAt: now, meta: { ...m.meta, sent_from_slack: true },
  });
  await recordSlackFiles(tx, workspaceId, { connectionId: m.connectionId, messageId: id, files: m.files, storage: m.storage });
  await tx.update(schema.conversations).set({ lastMessageAt: now }).where(eq(schema.conversations.id, conversation.id));
  await applyMessageToIssue(tx, workspaceId, issueId, "team_public", id, now);
  await tx.insert(schema.outbox).values({ workspaceId, type: "message.created", payload: { message_id: id, issue_id: issueId, visibility: "public", deliver: false, notify: false } });
  return "processed" as const;
}

async function editMessage(tx: Tx, workspaceId: string, channel: string, message: NonNullable<SlackMessage["message"]>, lookupName: (id: string) => Promise<SlackUser>) {
  const row = await slackRow(tx, channel, message.ts);
  if (!row || row.deletedAt) return "ignored" as const;
  // Our own text comes back changed without anybody editing it (link previews, reply counts): only a person's edit counts.
  if (row.source !== "slack" && !message.edited) return "ignored" as const;
  const filesChanged = await removeDeletedFiles(tx, workspaceId, row.id, message.files);
  const { body, bodyAst } = await renderText(message.text ?? "", message.rich, lookupName);
  if (filesChanged) await tx.insert(schema.outbox).values({ workspaceId, type: "message.updated", payload: { message_id: row.id, issue_id: row.issueId } });
  if (filesChanged && !body) return "processed" as const;
  if (!body || (body === row.bodyText && JSON.stringify(bodyAst) === JSON.stringify(row.bodyAst ?? null))) return filesChanged ? "processed" as const : "ignored" as const;
  await tx.update(schema.messages).set({ bodyText: body, bodyAst, editedAt: new Date() }).where(eq(schema.messages.id, row.id));
  if (row.issueId) await recordEvent(tx, workspaceId, row.issueId, "issue.message_edited", { type: "system", id: null }, { message_id: row.id, source: "slack" });
  await tx.insert(schema.outbox).values({ workspaceId, type: "message.updated", payload: { message_id: row.id, issue_id: row.issueId } });
  return "processed" as const;
}

/** Deletes are honoured for privacy: the text is erased; the timeline notes that a message was deleted. */
async function deleteMessage(tx: Tx, workspaceId: string, channel: string, deletedTs: string | undefined) {
  if (!deletedTs) return "ignored" as const;
  const row = await slackRow(tx, channel, deletedTs);
  if (!row || row.deletedAt) return "ignored" as const;
  await tx.update(schema.messages).set({ bodyText: "", bodyAst: null, deletedAt: new Date() }).where(eq(schema.messages.id, row.id));
  await removeMessageFiles(tx, workspaceId, row.id);
  await forgetAiAnswers(tx, sql`SELECT ${row.id}::text`);
  if (row.issueId) await recordEvent(tx, workspaceId, row.issueId, "issue.message_deleted", { type: "system", id: null }, { message_id: row.id, source: "slack" });
  await tx.insert(schema.outbox).values({ workspaceId, type: "message.updated", payload: { message_id: row.id, issue_id: row.issueId } });
  return "processed" as const;
}

/** A teammate's reply in an issue's triage thread: an internal note on the issue (never delivered — ADR-026/041). */
async function recordTriageNote(tx: Tx, workspaceId: string, m: { endpointId: string; threadTs: string; externalId: string; body: string; bodyAst: MessageDoc | null; author: SlackUser; meta: Record<string, unknown>; connectionId: string; files: SlackFileRef[] | undefined; storage: boolean }) {
  const [thread] = await tx.select().from(schema.issueSlackThreads)
    .where(and(eq(schema.issueSlackThreads.endpointId, m.endpointId), eq(schema.issueSlackThreads.threadTs, m.threadTs)));
  if (!thread) return "ignored" as const;
  const [dup] = await tx.select({ id: schema.messages.id }).from(schema.messages).where(and(eq(schema.messages.source, "slack"), eq(schema.messages.externalId, m.externalId)));
  if (dup) return "ignored" as const;
  // The issue may have been merged since the thread was posted: its notes belong where the conversation continues (ADR-055).
  const { id: issueId } = await lockCurrentIssue(tx, thread.issueId);
  // The note joins the issue's latest conversation, like a note written in Tickzy.
  const [latest] = await tx.select({ conversationId: schema.messages.conversationId }).from(schema.messages)
    .where(eq(schema.messages.issueId, issueId)).orderBy(desc(schema.messages.createdAt)).limit(1);
  if (!latest) return "ignored" as const;
  const [member] = m.author.email
    ? await tx.select({ id: schema.users.id }).from(schema.users).innerJoin(schema.memberships, eq(schema.memberships.userId, schema.users.id))
      .where(and(sql`lower(${schema.users.email}) = ${m.author.email}`, eq(schema.memberships.status, "active"))).limit(1)
    : [];
  const id = newId("message");
  const now = new Date();
  await tx.insert(schema.messages).values({
    id, workspaceId, conversationId: latest.conversationId, issueId, direction: "out", visibility: "internal",
    authorType: member ? "member" : "system", authorId: member?.id ?? null, bodyText: m.body, bodyAst: m.bodyAst, source: "slack", externalId: m.externalId,
    deliveryState: null, createdAt: now, meta: { ...m.meta, from_slack_triage: true },
  });
  await recordSlackFiles(tx, workspaceId, { connectionId: m.connectionId, messageId: id, files: m.files, storage: m.storage });
  await applyMessageToIssue(tx, workspaceId, issueId, "team_internal", id, now);
  await tx.insert(schema.outbox).values({ workspaceId, type: "message.created", payload: { message_id: id, issue_id: issueId, visibility: "internal", deliver: false, notify: false } });
  return "processed" as const;
}
