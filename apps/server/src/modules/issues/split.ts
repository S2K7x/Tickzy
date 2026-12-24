import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { AppError, isOpen, newId, type StatusCategory } from "@tickzy/shared";
import { schema, type Tx } from "@tickzy/db";
import { applyMessageToIssue, changeStatus, createIssue, issueKey, recordEvent, type EventActor, type Issue } from "./domain.ts";
import { authorName } from "../messages/service.ts";
import { titleFrom } from "../messages/inbound.ts";
import { correctSlaAfterMove } from "../sla/engine.ts";

/**
 * Splitting an issue (T-305b-2c, FR-3.6, ADR-054). Time mode (ADR-042) groups several top-level Slack messages into
 * one issue; when they turn out to be different requests, whole Slack threads move to a new issue with its own
 * conversation, so replies from Tickzy and later replies in Slack go to the right thread on their own.
 */
type Message = typeof schema.messages.$inferSelect;

/** Why a thread stays: the conversation's first thread, a thread begun on an earlier issue, or its start was deleted. */
export type Stays = "first" | "started_elsewhere" | "deleted";
export interface ThreadDto { message_id: string; author: string | null; text: string; created_at: string; messages: number; stays: Stays | null }
export interface SplitInput { threads: string[]; title?: string | undefined }

interface Thread { conversationId: string; ts: string; messages: Message[]; root: Message | null; stays: Stays | null }

const threadTs = (m: Message): string | null => {
  const ts = (m.meta as { slack_thread_ts?: unknown }).slack_thread_ts;
  return typeof ts === "string" && m.source === "slack" && m.visibility === "public" ? ts : null;
};
const messageTs = (m: Message) => m.externalId?.split(":")[1] ?? null;

/** The issue's messages grouped by Slack thread, oldest thread first. Messages without a known thread are left out. */
function groupThreads(messages: readonly Message[], threadKeys: ReadonlyMap<string, string | null>): Thread[] {
  const threads = new Map<string, Thread>();
  for (const m of messages) {
    const ts = threadTs(m);
    if (!ts) continue;
    const id = `${m.conversationId}|${ts}`;
    const t = threads.get(id) ?? { conversationId: m.conversationId, ts, messages: [], root: null, stays: null };
    t.messages.push(m);
    if (messageTs(m) === ts) t.root = m;
    threads.set(id, t);
  }
  const list = [...threads.values()];
  list.forEach((t, i) => {
    // The thread our replies are posted in stays with the issue; so does the oldest one: an issue is never left empty.
    t.stays = i === 0 || threadKeys.get(t.conversationId) === t.ts ? "first" : !t.root ? "started_elsewhere" : t.root.deletedAt ? "deleted" : null;
  });
  return list;
}

async function loadMessages(tx: Tx, issueId: string): Promise<{ messages: Message[]; keys: Map<string, string | null> }> {
  const messages = await tx.select().from(schema.messages).where(eq(schema.messages.issueId, issueId)).orderBy(asc(schema.messages.createdAt), asc(schema.messages.id));
  const ids = [...new Set(messages.map((m) => m.conversationId))];
  const conversations = ids.length ? await tx.select().from(schema.conversations).where(inArray(schema.conversations.id, ids)) : [];
  return { messages, keys: new Map(conversations.map((c) => [c.id, c.externalThreadKey])) };
}

export async function listThreads(tx: Tx, issueId: string): Promise<ThreadDto[]> {
  const { messages, keys } = await loadMessages(tx, issueId);
  const out: ThreadDto[] = [];
  for (const t of groupThreads(messages, keys)) {
    const shown = t.root ?? t.messages[0]!;
    out.push({
      message_id: shown.id, author: await authorName(tx, shown), text: shown.bodyText.slice(0, 200), created_at: shown.createdAt.toISOString(),
      messages: t.messages.filter((m) => !m.deletedAt).length, stays: t.stays,
    });
  }
  return out;
}

const isTurn = (m: Message) => m.visibility === "public" && m.meta.automated !== true;
const lastSide = (ms: readonly Message[]) => ms.filter(isTurn).at(-1)?.direction ?? null;

/**
 * Whose turn it is on the original once messages left. Only when their leaving changed who wrote last, and only if
 * the status said what the conversation said before — a status somebody chose otherwise is kept.
 */
export function turnAfterSplit(status: StatusCategory, before: "in" | "out" | null, after: "in" | "out" | null): StatusCategory | null {
  if (status === "waiting_on_customer" && before === "out" && after === "in") return "waiting_on_us";
  if (status === "waiting_on_us" && before === "in" && after === "out") return "waiting_on_customer";
  return null;
}

const maxDate = (ms: readonly Message[]) => ms.at(-1)?.createdAt ?? null;

export async function splitIssue(tx: Tx, workspaceId: string, actor: EventActor, issueId: string, input: SplitInput, prefix: string): Promise<{ issue: Issue; original: Issue }> {
  // Lock order messages → issue, as ingestion takes them (parentConversation, then applyMessageToIssue): a Slack reply
  // arriving now either lands before we read the thread, or waits and follows it to the new issue.
  await tx.select({ id: schema.messages.id }).from(schema.messages)
    .where(and(eq(schema.messages.issueId, issueId), eq(schema.messages.source, "slack"))).orderBy(asc(schema.messages.id)).for("update");
  const [before] = await tx.select().from(schema.issues).where(eq(schema.issues.id, issueId)).for("update");
  if (!before) throw new AppError("not_found", "Issue not found");
  if (before.statusCategory === "closed") throw new AppError("conflict", "Closed issues cannot be split.");

  const { messages, keys } = await loadMessages(tx, issueId);
  const wanted = new Set(input.threads);
  const chosen = groupThreads(messages, keys).filter((t) => t.stays === null && wanted.has(t.root!.id));
  const refuse = (issue: string) => new AppError("validation_failed", "These messages cannot be split off", [{ path: "threads", issue }]);
  if (chosen.length !== wanted.size) throw refuse("not a Slack thread that can move out of this issue");
  const from = chosen[0]!;
  if (chosen.some((t) => t.conversationId !== from.conversationId)) throw refuse("threads of different conversations");
  const [source] = await tx.select().from(schema.conversations).where(eq(schema.conversations.id, from.conversationId));
  const [taken] = await tx.select({ id: schema.conversations.id }).from(schema.conversations).where(and(eq(schema.conversations.channelKind, source!.channelKind),
    sql`${schema.conversations.endpointId} IS NOT DISTINCT FROM ${source!.endpointId}`, eq(schema.conversations.externalThreadKey, from.ts)));
  if (taken) throw new AppError("conflict", "Part of this Slack thread is already on another issue.");

  const movedIds = new Set(chosen.flatMap((t) => t.messages.map((m) => m.id)));
  const moved = messages.filter((m) => movedIds.has(m.id));
  const left = messages.filter((m) => !movedIds.has(m.id));
  const first = from.root!;

  // 1. The new issue, as if these messages had arrived on their own: same rules, at the times they were written.
  const created = await createIssue(tx, workspaceId, actor, {
    title: input.title ?? titleFrom(first.bodyText, `Split from ${issueKey(prefix, before.number)}`), channelKind: before.channelKind, priority: before.priority,
    accountId: before.accountId, requesterContactId: first.authorId, createdAt: moved[0]!.createdAt,
  });
  const conversationId = newId("conversation");
  await tx.insert(schema.conversations).values({ id: conversationId, workspaceId, channelKind: source!.channelKind, endpointId: source!.endpointId, externalThreadKey: from.ts, lastMessageAt: maxDate(moved) });
  await tx.update(schema.messages).set({ issueId: created.id, conversationId }).where(inArray(schema.messages.id, [...movedIds]));
  for (const m of moved) if (isTurn(m)) await applyMessageToIssue(tx, workspaceId, created.id, m.direction === "in" ? "customer_public" : "team_public", m.id, m.createdAt);

  // 2. The original, without them: timestamps, response timers, and whose turn it is.
  const now = new Date();
  await tx.update(schema.conversations).set({ lastMessageAt: maxDate(left.filter((m) => m.conversationId === source!.id)) }).where(eq(schema.conversations.id, source!.id));
  const turns = left.filter(isTurn);
  const customer = turns.filter((m) => m.direction === "in");
  const team = turns.filter((m) => m.direction === "out");
  // Replies that came with a merged issue before this one was answered are not its first response (ADR-055).
  const firstLeft = before.firstResponseAt ? team.find((m) => m.createdAt >= before.firstResponseAt!) : undefined;
  await tx.update(schema.issues).set({
    lastCustomerMessageAt: maxDate(customer), lastTeamMessageAt: maxDate(team), firstResponseAt: firstLeft?.createdAt ?? null, updatedAt: now, version: before.version + 1,
  }).where(eq(schema.issues.id, issueId));
  if (isOpen(before.statusCategory)) {
    const times = (ms: Message[]) => ms.map((m) => m.createdAt.getTime());
    await correctSlaAfterMove(tx, workspaceId, before, { customerAt: times(customer), teamAt: times(team), movedTeamAt: times(moved.filter((m) => isTurn(m) && m.direction === "out")) }, now);
  }
  const turn = turnAfterSplit(before.statusCategory, lastSide(messages), lastSide(left));
  if (turn) await changeStatus(tx, workspaceId, { type: "system", id: null }, issueId, { category: turn }, { now, automation: "split" });

  // 3. Both timelines say what happened; open screens refresh.
  await recordEvent(tx, workspaceId, created.id, "issue.split_from", actor, { issue_id: issueId, key: issueKey(prefix, before.number), messages: moved.length });
  await recordEvent(tx, workspaceId, issueId, "issue.split_to", actor, { issue_id: created.id, key: issueKey(prefix, created.number), messages: moved.length });
  await tx.insert(schema.outbox).values({ workspaceId, type: "issue.updated", payload: { issue_id: issueId, fields: ["messages"] } });
  await tx.update(schema.issues).set({ updatedAt: now }).where(eq(schema.issues.id, created.id));
  const rows = await tx.select().from(schema.issues).where(inArray(schema.issues.id, [created.id, issueId]));
  return { issue: rows.find((r) => r.id === created.id)!, original: rows.find((r) => r.id === issueId)! };
}
