import { asc, eq, sql } from "drizzle-orm";
import { isOpen } from "@tickzy/shared";
import { schema, type Tx } from "@tickzy/db";
import { changeStatus, lockCurrentIssue, type Issue } from "./domain.ts";
import { correctSlaAfterMove } from "../sla/engine.ts";

/**
 * A reply the customer never received is not a reply (T-303b-2a, ADR-057): the issue is the team's turn again and the
 * response clocks the reply had met are owed again, from when they started.
 */
type Message = typeof schema.messages.$inferSelect;
type TurnFields = Pick<Message, "visibility" | "direction" | "deliveryState" | "meta" | "createdAt">;

/** Known not to have reached the customer. A spam complaint is shown as failed too, but that email did arrive. */
export const isUndelivered = (m: Pick<Message, "deliveryState" | "meta">): boolean => m.deliveryState === "failed" && m.meta.spam_complaint !== true;

/** Counts for whose turn it is: public, written by somebody (not automated mail), and not undelivered. */
export const isTurn = (m: TurnFields): boolean => m.visibility === "public" && m.meta.automated !== true && !isUndelivered(m);

/** When a message counted: when it was written, or for a reply that was sent again, when that was asked for. */
export const turnAt = (m: Pick<Message, "createdAt" | "meta">): Date => (typeof m.meta.retried_at === "string" ? new Date(m.meta.retried_at) : m.createdAt);

/** The messages that count, in the order they counted. */
export const turnsOf = <T extends TurnFields>(ms: readonly T[]): T[] => ms.filter(isTurn).sort((a, b) => turnAt(a).getTime() - turnAt(b).getTime());

/**
 * Locks a message, then the issue it is on: the order split, merge and ingestion take (ADR-055). Both of the former lock
 * an issue's messages before moving them, so the message stays on this issue until the transaction ends.
 */
export async function lockMessageAndIssue(tx: Tx, messageId: string): Promise<{ message: Message; issue: Issue | null } | null> {
  const [message] = await tx.select().from(schema.messages).where(eq(schema.messages.id, messageId)).for("update");
  if (!message) return null;
  return { message, issue: message.issueId ? await lockCurrentIssue(tx, message.issueId) : null };
}

export interface DeliveryFailure {
  /** Shown to the agent under the reply. */
  reason: string;
  /** Only a message in one of these states is changed (a late or repeated report changes nothing). */
  from: readonly ("pending" | "sent")[];
  meta?: Record<string, unknown>;
  /** Extra facts for `message.delivery_failed`. */
  event?: Record<string, unknown>;
}

/** Marks a reply failed, announces it, and — if the customer did not get it — takes the turn back. False: nothing changed. */
export async function failDelivery(tx: Tx, workspaceId: string, messageId: string, f: DeliveryFailure): Promise<boolean> {
  const locked = await lockMessageAndIssue(tx, messageId);
  if (!locked || !(f.from as readonly (string | null)[]).includes(locked.message.deliveryState)) return false;
  const [m] = await tx.update(schema.messages).set({
    deliveryState: "failed", meta: sql`${schema.messages.meta} || ${JSON.stringify({ ...f.meta, delivery_error: f.reason.slice(0, 500) })}::jsonb`,
  }).where(eq(schema.messages.id, messageId)).returning();
  await tx.insert(schema.outbox).values({ workspaceId, type: "message.delivery_failed", payload: { message_id: messageId, issue_id: m!.issueId, ...f.event } });
  if (locked.issue && isUndelivered(m!)) await takeTurnBack(tx, workspaceId, locked.issue, m!);
  return true;
}

/** Resolved, closed and ignored issues stay as somebody left them; the timeline shows the failed reply. */
async function takeTurnBack(tx: Tx, workspaceId: string, issue: Issue, failed: Message): Promise<void> {
  if (!isOpen(issue.statusCategory)) return;
  const now = new Date();
  const turns = turnsOf(await tx.select().from(schema.messages).where(eq(schema.messages.issueId, issue.id)).orderBy(asc(schema.messages.createdAt), asc(schema.messages.id)));
  const team = turns.filter((m) => m.direction === "out");
  const times = (ms: readonly Message[]) => ms.map((m) => turnAt(m).getTime());
  // Replies that came with a merged issue before this one was answered are not its first response (ADR-055).
  const first = issue.firstResponseAt ? team.find((m) => turnAt(m) >= issue.firstResponseAt!) : undefined;
  const last = team.at(-1);
  await tx.update(schema.issues).set({ firstResponseAt: first ? turnAt(first) : null, lastTeamMessageAt: last ? turnAt(last) : null, updatedAt: now, version: issue.version + 1 })
    .where(eq(schema.issues.id, issue.id));
  await correctSlaAfterMove(tx, workspaceId, issue, { customerAt: times(turns.filter((m) => m.direction === "in")), teamAt: times(team), movedTeamAt: [turnAt(failed).getTime()] }, now);
  // Something said later in the same conversation already decided whose turn it is.
  const superseded = turns.some((m) => m.conversationId === failed.conversationId && turnAt(m) > turnAt(failed));
  if (issue.statusCategory === "waiting_on_customer" && !superseded) {
    await changeStatus(tx, workspaceId, { type: "system", id: null }, issue.id, { category: "waiting_on_us" }, { now, automation: "reply_undelivered" });
  }
}
