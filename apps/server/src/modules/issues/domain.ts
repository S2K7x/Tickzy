import { and, eq, sql } from "drizzle-orm";
import { AppError, applyMessage, canTransition, newId, timestampsForTransition, type LifecycleOutcome, type MessageKind, type Priority, type StatusCategory } from "@tickzy/shared";
import { schema, type ChannelKind, type Tx } from "@tickzy/db";
import type { Actor } from "../../http/auth.ts";
import { applySlaEvents, startSlaForNewIssue } from "../sla/engine.ts";

/**
 * Issue domain operations (T-202). They run inside a caller-provided tenant transaction (withWorkspace) so API
 * handlers, channel ingestion (M3) and jobs share one implementation. Status rules come from @tickzy/shared.
 */
export type Issue = typeof schema.issues.$inferSelect;

export const issueKey = (prefix: string, number: number) => `${prefix}-${number}`;

/** The workspace's default status for a category (seeded per workspace; exactly one per category). */
export async function defaultStatusId(tx: Tx, category: StatusCategory): Promise<string> {
  const [row] = await tx
    .select({ id: schema.statuses.id })
    .from(schema.statuses)
    .where(and(eq(schema.statuses.category, category), eq(schema.statuses.isDefault, true)));
  if (!row) throw new Error(`workspace has no default status for ${category}`);
  return row.id;
}

export type EventActor = Actor | { type: "system" | "ai" | "contact"; id: string | null };

/** Appends to the issue timeline (append-only table). */
export async function recordEvent(tx: Tx, workspaceId: string, issueId: string, type: string, actor: EventActor, data: Record<string, unknown>) {
  const [ev] = await tx.insert(schema.issueEvents).values({ workspaceId, issueId, type, actorType: actor.type, actorId: actor.id, data }).returning({ id: schema.issueEvents.id });
  // Every assignment (manual, API, bulk, round-robin) passes here: announce it so the new assignee is notified
  // (T-404c, ADR-051). The event id makes the notification idempotent per assignment.
  if (type === "issue.assigned" && typeof data.to === "string") {
    await tx.insert(schema.outbox).values({ workspaceId, type: "issue.assigned", payload: {
      issue_id: issueId, event_id: ev!.id, to: data.to, actor_type: actor.type, actor_id: actor.id,
      automation: typeof data.automation === "string" ? data.automation : null,
    } });
  }
}

/**
 * Locks an issue for writing a message and returns it — or, when it was merged, the issue its conversations continue on
 * (ADR-055). A merge in progress is waited for, so a message never lands on an issue that has just been merged.
 * Each try is a savepoint: rolling it back releases the merged issue before the next one is locked. Holding one while
 * waiting for the other would deadlock with a merge, which locks both.
 */
export async function lockCurrentIssue(tx: Tx, issueId: string): Promise<Issue> {
  for (let id = issueId; ;) {
    try {
      return await tx.transaction(async (sp) => {
        const [issue] = await sp.select().from(schema.issues).where(eq(schema.issues.id, id)).for("update");
        if (!issue) throw new AppError("not_found", "Issue not found");
        if (issue.mergedIntoIssueId) throw new MergedInto(issue.mergedIntoIssueId);
        return issue;
      });
    } catch (err) {
      if (!(err instanceof MergedInto)) throw err;
      id = err.issueId;
    }
  }
}
class MergedInto extends Error {
  readonly issueId: string;
  constructor(issueId: string) { super("merged"); this.issueId = issueId; }
}

export interface CreateIssueInput {
  title: string;
  channelKind: ChannelKind;
  priority?: Priority | undefined;
  category?: StatusCategory | undefined;   // default: triage
  accountId?: string | null | undefined;
  requesterContactId?: string | null | undefined;
  /** When the customer asked, if that was before now (split, ADR-054): age and SLA timers count from then. */
  createdAt?: Date | undefined;
}

export async function createIssue(tx: Tx, workspaceId: string, actor: EventActor, input: CreateIssueInput): Promise<Issue> {
  const category = input.category ?? "triage";
  const numberRes = await tx.execute(sql`SELECT next_issue_number() AS n`);
  const number = Number(numberRes.rows[0]?.n);
  if (!Number.isInteger(number) || number < 1) throw new Error("issue counter missing for workspace");
  const [issue] = await tx.insert(schema.issues).values({
    id: newId("issue"),
    workspaceId,
    number,
    title: input.title,
    statusCategory: category,
    statusId: await defaultStatusId(tx, category),
    priority: input.priority ?? "normal",
    channelKind: input.channelKind,
    accountId: input.accountId ?? null,
    requesterContactId: input.requesterContactId ?? null,
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
  }).returning();
  await recordEvent(tx, workspaceId, issue!.id, "issue.created", actor, { number, category, channel: input.channelKind });
  await tx.insert(schema.outbox).values({ workspaceId, type: "issue.created", payload: { issue_id: issue!.id, number } });
  await startSlaForNewIssue(tx, workspaceId, issue!);
  const [withSla] = await tx.select().from(schema.issues).where(eq(schema.issues.id, issue!.id));
  return withSla!;
}

/** Built-in rules that change an issue's status (auto-close ADR-050, split ADR-054, merge ADR-055, undelivered reply ADR-057); recorded as the event's reason and `automation`. */
export type StatusAutomation = "auto_close" | "split" | "merge" | "reply_undelivered";

/**
 * Status change by a person, a token or a built-in automation. `statusId` may name a custom status; its category
 * decides the lifecycle. `expectedVersion` enables optimistic concurrency (409 when someone changed the issue
 * meanwhile). `automation` names the built-in rule making the change (actor `system`, ADR-050).
 */
export async function changeStatus(tx: Tx, workspaceId: string, actor: EventActor, issueId: string, target: { statusId?: string; category?: StatusCategory }, opts: { expectedVersion?: number; now?: Date; automation?: StatusAutomation } = {}): Promise<Issue> {
  const [issue] = await tx.select().from(schema.issues).where(eq(schema.issues.id, issueId)).for("update");
  if (!issue) throw new AppError("not_found", "Issue not found");
  if (opts.expectedVersion !== undefined && opts.expectedVersion !== issue.version) {
    throw new AppError("conflict", "The issue was changed by someone else. Reload and try again.");
  }
  let statusId: string;
  let category: StatusCategory;
  if (target.statusId) {
    const [st] = await tx.select().from(schema.statuses).where(eq(schema.statuses.id, target.statusId));
    if (!st || st.archivedAt) throw new AppError("validation_failed", "Unknown status", [{ path: "status_id", issue: "not found" }]);
    statusId = st.id;
    category = st.category;
  } else if (target.category) {
    category = target.category;
    statusId = await defaultStatusId(tx, category);
  } else {
    throw new AppError("validation_failed", "A status or category is required");
  }
  if (statusId === issue.statusId) return issue;
  if (category !== issue.statusCategory && !canTransition(issue.statusCategory, category)) {
    throw new AppError("conflict", issue.statusCategory === "closed" ? "Closed issues cannot be reopened; a follow-up opens a new issue." : "Status change not allowed");
  }
  const now = opts.now ?? new Date();
  const clock = category === issue.statusCategory ? {} : timestampsForTransition({
    status_category: issue.statusCategory, first_response_at: issue.firstResponseAt, resolved_at: issue.resolvedAt,
    closed_at: issue.closedAt, last_customer_message_at: issue.lastCustomerMessageAt, last_team_message_at: issue.lastTeamMessageAt,
  }, category, now);
  const [updated] = await tx.update(schema.issues).set({
    statusId,
    statusCategory: category,
    ...("resolved_at" in clock ? { resolvedAt: clock.resolved_at ?? null } : {}),
    ...("closed_at" in clock ? { closedAt: clock.closed_at ?? null } : {}),
    updatedAt: now,
    version: issue.version + 1,
  }).where(eq(schema.issues.id, issueId)).returning();
  await recordEvent(tx, workspaceId, issueId, "issue.status_changed", actor, {
    from: { category: issue.statusCategory, status_id: issue.statusId }, to: { category, status_id: statusId },
    ...(opts.automation ? { reason: opts.automation, automation: opts.automation } : { reason: "manual" }),
  });
  if (category !== issue.statusCategory) {
    await applySlaEvents(tx, workspaceId, issue, [{ type: "status_changed", at: now.getTime(), from: issue.statusCategory, to: category }]);
  }
  await tx.insert(schema.outbox).values({ workspaceId, type: "issue.updated", payload: { issue_id: issueId, fields: ["status"] } });
  return updated!;
}

/**
 * Whose-turn automation (FR-3.2, T-206): applies the pure lifecycle rules for a message to its issue and persists the
 * result — status (the category's default status), response timestamps, version — inside the caller's transaction.
 * Automatic transitions are timeline events by the system with the rule's reason. A `new_issue` outcome (customer
 * wrote on a closed issue) is returned for the caller to open a follow-up; nothing on the closed issue changes.
 */
export async function applyMessageToIssue(tx: Tx, workspaceId: string, issueId: string, kind: MessageKind, messageId: string, now: Date = new Date()): Promise<{ issue: Issue; outcome: LifecycleOutcome }> {
  const [issue] = await tx.select().from(schema.issues).where(eq(schema.issues.id, issueId)).for("update");
  if (!issue) throw new AppError("not_found", "Issue not found");
  const { patch, outcome } = applyMessage({
    status_category: issue.statusCategory, first_response_at: issue.firstResponseAt, resolved_at: issue.resolvedAt,
    closed_at: issue.closedAt, last_customer_message_at: issue.lastCustomerMessageAt, last_team_message_at: issue.lastTeamMessageAt,
  }, kind, now);
  if (Object.keys(patch).length === 0) return { issue, outcome };
  const set: Partial<typeof schema.issues.$inferInsert> = { updatedAt: now, version: issue.version + 1 };
  if (patch.status_category && patch.status_category !== issue.statusCategory) {
    set.statusCategory = patch.status_category;
    set.statusId = await defaultStatusId(tx, patch.status_category);
  }
  if ("resolved_at" in patch) set.resolvedAt = patch.resolved_at ?? null;
  if ("closed_at" in patch) set.closedAt = patch.closed_at ?? null;
  if (patch.first_response_at) set.firstResponseAt = patch.first_response_at;
  if (patch.last_customer_message_at) set.lastCustomerMessageAt = patch.last_customer_message_at;
  if (patch.last_team_message_at) set.lastTeamMessageAt = patch.last_team_message_at;
  const [updated] = await tx.update(schema.issues).set(set).where(eq(schema.issues.id, issueId)).returning();
  if (outcome.action === "transition") {
    await recordEvent(tx, workspaceId, issueId, "issue.status_changed", { type: "system", id: null }, {
      from: { category: issue.statusCategory, status_id: issue.statusId }, to: { category: outcome.to, status_id: set.statusId }, reason: outcome.reason, message_id: messageId,
    });
    await tx.insert(schema.outbox).values({ workspaceId, type: "issue.status_changed", payload: { issue_id: issueId, from: issue.statusCategory, to: outcome.to, reason: outcome.reason } });
  }
  // SLA timers (ADR-046): the message, then the status change it caused, at the message's time.
  if (kind !== "team_internal" && outcome.action !== "new_issue") {
    const at = now.getTime();
    await applySlaEvents(tx, workspaceId, issue, [
      kind === "customer_public" ? { type: "customer_message", at } : { type: "team_reply", at },
      ...(outcome.action === "transition" ? [{ type: "status_changed" as const, at, from: issue.statusCategory, to: outcome.to }] : []),
    ]);
  }
  return { issue: updated!, outcome };
}
