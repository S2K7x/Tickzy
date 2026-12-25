import { and, desc, eq, sql } from "drizzle-orm";
import { AppError, newId } from "@tickzy/shared";
import { schema, withWorkspace, type ChannelKind, type Db, type Tx } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";
import { resolveIssueRef } from "../issues/service.ts";
import { applyMessageToIssue, issueKey, lockCurrentIssue } from "../issues/domain.ts";
import { failDelivery, lockMessageAndIssue } from "../issues/undelivered.ts";
import { QUEUE_RETRY_LIMIT } from "../../jobs/queue.ts";
import { PermanentDeliveryError, type DeliveryRegistry } from "./delivery.ts";

export interface MessageDto {
  id: string; issue_id: string | null; conversation_id: string;
  visibility: "public" | "internal"; direction: "in" | "out";
  author: { type: "contact" | "member" | "ai" | "system"; id: string | null; name: string | null };
  body: { text: string; ast: unknown };
  source: ChannelKind; delivery_state: "pending" | "sent" | "failed" | "received" | null;
  attachments: never[]; created_at: string;
}

type MessageRow = typeof schema.messages.$inferSelect;

/** Display name of a message author (member, contact or API token). */
export async function authorName(tx: Tx, m: Pick<MessageRow, "authorType" | "authorId">): Promise<string | null> {
  if (!m.authorId) return null;
  if (m.authorType === "member") {
    const [u] = await tx.select({ name: schema.users.name, email: schema.users.email }).from(schema.users).where(eq(schema.users.id, m.authorId));
    return u ? u.name || u.email : null;
  }
  if (m.authorType === "contact") {
    const [c] = await tx.select({ name: schema.contacts.name }).from(schema.contacts).where(eq(schema.contacts.id, m.authorId));
    return c?.name || null;
  }
  if (m.authorType === "system" && m.authorId.startsWith("tok_")) {
    const [tk] = await tx.select({ name: schema.apiTokens.name }).from(schema.apiTokens).where(eq(schema.apiTokens.id, m.authorId));
    return tk ? `API: ${tk.name}` : null;
  }
  return null;
}

async function toDto(tx: Tx, m: MessageRow): Promise<MessageDto> {
  return {
    id: m.id, issue_id: m.issueId, conversation_id: m.conversationId, visibility: m.visibility, direction: m.direction,
    author: { type: m.authorType, id: m.authorId, name: await authorName(tx, m) },
    body: { text: m.bodyText, ast: m.bodyAst ?? null }, source: m.source, delivery_state: m.deliveryState,
    attachments: [], created_at: m.createdAt.toISOString(),
  };
}

/**
 * The conversation a reply belongs to: the chosen one (it must be part of the issue), else the one the customer wrote in
 * last — a merged issue has several (ADR-055) — else the most recently active one, else a new one in the issue's channel.
 */
async function replyConversation(tx: Tx, workspaceId: string, issue: typeof schema.issues.$inferSelect, chosen?: string) {
  const [latest] = await tx.select({ c: schema.conversations }).from(schema.messages)
    .innerJoin(schema.conversations, eq(schema.conversations.id, schema.messages.conversationId))
    .where(and(eq(schema.messages.issueId, issue.id), chosen ? eq(schema.conversations.id, chosen) : undefined))
    .orderBy(sql`(${schema.messages.direction} = 'in' AND ${schema.messages.deletedAt} IS NULL AND NOT ${schema.messages.meta} ? 'automated') DESC`, sql`(${schema.messages.visibility} = 'public') DESC`, desc(schema.messages.createdAt)).limit(1);
  if (latest) return latest.c;
  if (chosen) throw new AppError("validation_failed", "This conversation is not part of the issue", [{ path: "conversation_id", issue: "not part of this issue" }]);
  const [created] = await tx.insert(schema.conversations).values({ id: newId("conversation"), workspaceId, channelKind: issue.channelKind }).returning();
  return created!;
}

export interface PostMessageInput {
  body: string;
  visibility: "public" | "internal";
  /** Which of the issue's conversations a reply goes to (ADR-055); default: where the customer wrote last. */
  conversation_id?: string | undefined;
}

export function createMessagesService(db: Db, channels: DeliveryRegistry) {
  return {
    /**
     * Posts a reply (public) or internal note on an issue. Public replies on a channel with a delivery adapter are
     * queued (`pending`) via the outbox; internal notes are never queued — and the database refuses it anyway.
     * The caller checks the permission for the visibility (issues:reply / issues:note).
     */
    async post(ctx: MemberContext, issueRef: string, input: PostMessageInput): Promise<MessageDto> {
      return withWorkspace(db, ctx, async (tx) => {
        const found = await resolveIssueRef(tx, issueRef);
        const issue = await lockCurrentIssue(tx, found.id);
        if (issue.id !== found.id) {
          const [ws] = await tx.select({ p: schema.workspaces.issuePrefix }).from(schema.workspaces).limit(1);
          throw new AppError("conflict", `This issue was merged. The conversation continues on ${issueKey(ws!.p, issue.number)}.`);
        }
        const conversation = await replyConversation(tx, ctx.workspaceId, issue, input.conversation_id);
        const deliverable = input.visibility === "public" && channels.adapterFor(conversation.channelKind) !== null;
        const now = new Date();
        const [m] = await tx.insert(schema.messages).values({
          id: newId("message"), workspaceId: ctx.workspaceId, conversationId: conversation.id, issueId: issue.id,
          direction: "out", visibility: input.visibility,
          authorType: ctx.actor.type === "user" ? "member" : "system", authorId: ctx.actor.id,
          bodyText: input.body, source: ctx.actor.type === "api_token" ? "api" : "ui",
          deliveryState: deliverable ? "pending" : null, createdAt: now,
        }).returning();
        await tx.update(schema.conversations).set({ lastMessageAt: now }).where(eq(schema.conversations.id, conversation.id));
        // T-206: a public reply hands the turn to the customer and stamps first response; notes change nothing.
        await applyMessageToIssue(tx, ctx.workspaceId, issue.id, input.visibility === "public" ? "team_public" : "team_internal", m!.id, now);
        await tx.insert(schema.outbox).values({
          workspaceId: ctx.workspaceId, type: "message.created",
          payload: { message_id: m!.id, issue_id: issue.id, visibility: input.visibility, deliver: deliverable },
        });
        return toDto(tx, m!);
      });
    },

    /**
     * Re-queues a failed public message (FR-2.4: failures visible with retry). It counts as the team's reply again, from
     * now (ADR-057); what is known about the earlier attempt is dropped, so a late report about it changes nothing.
     */
    async retry(ctx: MemberContext, messageId: string): Promise<MessageDto> {
      return withWorkspace(db, ctx, async (tx) => {
        const now = new Date();
        const issue = (await lockMessageAndIssue(tx, messageId))?.issue;
        const [m] = await tx.update(schema.messages).set({ deliveryState: "pending", providerMessageId: null,
          meta: sql`(${schema.messages.meta} - ARRAY['delivery_error', 'bounce', 'spam_complaint', 'delivered_at', 'blocked_recipient', 'recipient_unblocked_at']) || ${JSON.stringify({ retried_at: now.toISOString() })}::jsonb` })
          .where(and(eq(schema.messages.id, messageId), eq(schema.messages.deliveryState, "failed"), eq(schema.messages.visibility, "public")))
          .returning();
        if (!m) {
          const [exists] = await tx.select({ id: schema.messages.id }).from(schema.messages).where(eq(schema.messages.id, messageId));
          if (!exists) throw new AppError("not_found", "Message not found");
          throw new AppError("conflict", "Only failed messages can be retried");
        }
        const [c] = await tx.select({ kind: schema.conversations.channelKind }).from(schema.conversations).where(eq(schema.conversations.id, m.conversationId));
        // Nothing would ever send it: it would stay "Sending…" and count as answered.
        if (!c || !channels.adapterFor(c.kind)) throw new AppError("conflict", "Replies cannot be sent on this channel right now.");
        if (issue) await applyMessageToIssue(tx, ctx.workspaceId, issue.id, "team_public", m.id, now);
        await tx.insert(schema.outbox).values({ workspaceId: ctx.workspaceId, type: "message.retry_requested", payload: { message_id: m.id, issue_id: m.issueId, visibility: "public", deliver: true } });
        return toDto(tx, m);
      });
    },
  };
}

/**
 * Worker side (queue `deliver-message`): sends one pending public message through its channel adapter.
 * Idempotent: anything not public+pending is skipped, so replays and retries never double-send a delivered message.
 * On the final failed attempt the message is marked `failed` (visible, retryable) instead of retrying forever.
 */
export async function deliverPendingMessage(
  db: Db, channels: DeliveryRegistry,
  job: { workspaceId: string; messageId: string; retryCount: number },
  log: (msg: string, err?: unknown) => void = () => undefined,
): Promise<"sent" | "failed" | "skipped"> {
  const loaded = await withWorkspace(db, { workspaceId: job.workspaceId }, async (tx) => {
    const [row] = await tx.select({ m: schema.messages, c: schema.conversations }).from(schema.messages)
      .innerJoin(schema.conversations, eq(schema.conversations.id, schema.messages.conversationId))
      .where(eq(schema.messages.id, job.messageId));
    return row;
  });
  if (!loaded || loaded.m.visibility !== "public" || loaded.m.deliveryState !== "pending") {
    if (loaded?.m.visibility === "internal") log(`refused to deliver internal note ${job.messageId}`);
    return "skipped";
  }
  const adapter = channels.adapterFor(loaded.c.channelKind);
  if (!adapter) return "skipped";
  try {
    const { externalId, providerMessageId, meta } = await adapter.deliver({
      workspaceId: job.workspaceId, messageId: loaded.m.id, conversationId: loaded.c.id, externalThreadKey: loaded.c.externalThreadKey,
      endpointId: loaded.c.endpointId, bodyText: loaded.m.bodyText, bodyAst: loaded.m.bodyAst,
    });
    await withWorkspace(db, { workspaceId: job.workspaceId }, async (tx) => {
      const updated = await tx.update(schema.messages).set({ deliveryState: "sent", externalId, providerMessageId: providerMessageId ?? null,
        ...(meta ? { meta: sql`${schema.messages.meta} || ${JSON.stringify(meta)}::jsonb` } : {}) })
        .where(and(eq(schema.messages.id, loaded.m.id), eq(schema.messages.deliveryState, "pending"))).returning({ id: schema.messages.id });
      // Announce it (realtime): an open timeline otherwise keeps showing "Sending…" until reloaded.
      if (updated.length) await tx.insert(schema.outbox).values({ workspaceId: job.workspaceId, type: "message.delivered", payload: { message_id: loaded.m.id, issue_id: loaded.m.issueId } });
    });
    return "sent";
  } catch (err) {
    const permanent = err instanceof PermanentDeliveryError;
    if (!permanent && job.retryCount < QUEUE_RETRY_LIMIT) throw err; // let the queue retry with backoff
    log(`delivery of ${job.messageId} failed${permanent ? " permanently" : ` after ${job.retryCount + 1} attempts`}`, err);
    // The reason shown to the agent: the adapter's own wording for permanent failures, a generic one otherwise.
    const reason = permanent ? err.message.slice(0, 500) : "The channel did not accept the message after several attempts.";
    await withWorkspace(db, { workspaceId: job.workspaceId }, (tx) => failDelivery(tx, job.workspaceId, loaded.m.id, { reason, from: ["pending"], ...(permanent && err.meta ? { meta: err.meta } : {}) }));
    return "failed";
  }
}

