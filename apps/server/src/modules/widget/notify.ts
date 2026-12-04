import { and, asc, desc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { schema, withWorkspace, type Db, type Tx } from "@tickzy/db";
import { isId } from "@tickzy/shared";
import type { EmailTransport } from "../../lib/email.ts";
import { randomBase32 } from "../../lib/tokens.ts";
import { authorName } from "../messages/service.ts";

/**
 * Widget email fallback (T-308c, ADR-043). A team reply the visitor has not seen within a few minutes is emailed —
 * only to the email the host's backend vouched for in a signed (HMAC-verified) session, never to an address an
 * anonymous visitor typed (that would let anyone make us email a victim, TM-11). Unseen replies are batched into one
 * email; the state row is locked while checking, so concurrent jobs never send twice; each email links to an unsubscribe.
 */
export const WIDGET_NOTIFY_DELAY_MS = 5 * 60_000;

export type NotifyOutcome = "sent" | "not_widget" | "anonymous" | "no_email" | "opted_out" | "nothing_unseen";

/** The conversation's state row (created on first use, with its unsubscribe token); `lock` holds it until commit. */
async function stateOf(tx: Tx, workspaceId: string, conversationId: string, lock = false) {
  await tx.insert(schema.widgetConversationState).values({ conversationId, workspaceId, unsubscribeToken: randomBase32(20) }).onConflictDoNothing();
  const q = tx.select().from(schema.widgetConversationState).where(eq(schema.widgetConversationState.conversationId, conversationId));
  const [s] = lock ? await q.for("update") : await q;
  return s!;
}

/** The visitor had the chat open (polled with `seen`) or wrote in it. */
export async function markSeen(tx: Tx, workspaceId: string, conversationId: string): Promise<void> {
  await stateOf(tx, workspaceId, conversationId);
  await tx.update(schema.widgetConversationState).set({ seenAt: sql`now()` }).where(eq(schema.widgetConversationState.conversationId, conversationId));
}

/** On `message.delivered`: the conversation to check later, when the delivered message is a team reply in a widget chat. */
export async function widgetReplyToCheck(db: Db, workspaceId: string, messageId: string): Promise<string | null> {
  return withWorkspace(db, { workspaceId }, async (tx) => {
    const [row] = await tx.select({ conversationId: schema.messages.conversationId, kind: schema.conversations.channelKind })
      .from(schema.messages).innerJoin(schema.conversations, eq(schema.conversations.id, schema.messages.conversationId))
      .where(and(eq(schema.messages.id, messageId), eq(schema.messages.direction, "out"), eq(schema.messages.visibility, "public")));
    return row?.kind === "widget" ? row.conversationId : null;
  });
}

export async function notifyUnseenReplies(db: Db, email: EmailTransport, job: { workspaceId: string; conversationId: string; widgetOrigin: string }): Promise<NotifyOutcome> {
  return withWorkspace(db, { workspaceId: job.workspaceId }, async (tx) => {
    const [conv] = await tx.select().from(schema.conversations).where(eq(schema.conversations.id, job.conversationId));
    if (!conv || conv.channelKind !== "widget" || !conv.endpointId) return "not_widget";
    // Only verified users have a `user:` conversation; anonymous visitors (`visitor:`) are never emailed.
    const threadKey = conv.externalThreadKey ?? "";
    if (!threadKey.startsWith("user:")) return "anonymous";
    const userId = threadKey.slice("user:".length);
    const [visitor] = await tx.select({ email: schema.widgetVisitors.verifiedEmail }).from(schema.widgetVisitors)
      .where(and(eq(schema.widgetVisitors.endpointId, conv.endpointId), eq(schema.widgetVisitors.externalUserId, userId), isNotNull(schema.widgetVisitors.verifiedEmail)))
      .orderBy(desc(schema.widgetVisitors.lastSeenAt)).limit(1);
    if (!visitor?.email) return "no_email";
    // Row lock: concurrent checks of one conversation run one after another, and later ones see the new notified_at.
    const state = await stateOf(tx, job.workspaceId, conv.id, true);
    if (state.emailOptOut) return "opted_out";
    // Cutoff in SQL (microseconds): JS Dates would truncate to milliseconds and could re-send a reply.
    const cutoff = sql`(SELECT GREATEST(coalesce(seen_at, '-infinity'), coalesce(notified_at, '-infinity')) FROM widget_conversation_state WHERE conversation_id = ${conv.id})`;
    const unseen = await tx.select().from(schema.messages).where(and(eq(schema.messages.conversationId, conv.id), eq(schema.messages.direction, "out"),
      eq(schema.messages.visibility, "public"), isNull(schema.messages.deletedAt), eq(schema.messages.deliveryState, "sent"),
      gt(schema.messages.createdAt, cutoff))).orderBy(asc(schema.messages.createdAt)).limit(20);
    if (!unseen.length) return "nothing_unseen";
    await tx.update(schema.widgetConversationState).set({ notifiedAt: sql`now()` }).where(eq(schema.widgetConversationState.conversationId, conv.id));
    const [ws] = await tx.select({ name: schema.workspaces.name }).from(schema.workspaces).where(eq(schema.workspaces.id, job.workspaceId));
    const team = ws?.name ?? "Support";
    const parts: string[] = [];
    for (const m of unseen) parts.push(`${(await authorName(tx, m)) ?? team}:\n${m.bodyText}`);
    const unsubscribe = `${job.widgetOrigin}/widget/unsubscribe?w=${encodeURIComponent(job.workspaceId)}&t=${state.unsubscribeToken}`;
    // Sent inside the transaction: if sending fails, the claim rolls back and the job's retry tries again.
    await email.send({
      to: visitor.email,
      subject: `New ${unseen.length === 1 ? "reply" : "replies"} from ${team}`,
      text: `${team} replied to your chat:\n\n${parts.join("\n\n")}\n\n` +
        `To answer, open the chat where you contacted ${team}. Replies to this email are not received.\n\n` +
        `Stop emails about this chat: ${unsubscribe}\n`,
    });
    return "sent";
  });
}

/** Unsubscribe by the token from the email (no sign-in). Returns false for an unknown token. */
export async function unsubscribeWidgetEmails(db: Db, workspaceId: string, token: string): Promise<boolean> {
  if (!/^[a-z2-7]{32}$/.test(token) || !isId(workspaceId, "workspace")) return false;
  return withWorkspace(db, { workspaceId }, async (tx) => {
    const rows = await tx.update(schema.widgetConversationState).set({ emailOptOut: true })
      .where(eq(schema.widgetConversationState.unsubscribeToken, token)).returning({ id: schema.widgetConversationState.conversationId });
    return rows.length > 0;
  });
}
