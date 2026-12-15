import { and, desc, eq, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { AppError, isId, newId } from "@tickzy/shared";
import { SLA_METRICS, type SlaMetric } from "@tickzy/shared/sla";
import { schema, withWorkspace, type Db, type NotificationType, type Tx } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";
import { preferencesOf } from "./deliverable.ts";

/**
 * In-app notifications (T-402b-2, FR-5.4, ADR-047). The worker turns announcements (SLA warnings and breaches;
 * assignments, T-404c/ADR-051) into one personal row per recipient; members list theirs and mark them read. Recipients of an SLA
 * announcement: the assignee; an unassigned issue → the active members of its team; no team (or nobody active in it)
 * → every active admin and agent. Ignored issues never notify (FR-3.1).
 */
export interface NotificationDto {
  id: string;
  type: NotificationType;
  issue: { id: string; key: string; title: string };
  /** SLA announcements: the metric and its deadline. Assignments: who assigned it (a person's name, or null) and the
   * built-in automation that did (e.g. "round_robin"), if any. */
  data: { metric: SlaMetric | null; due_at: string | null; by: string | null; automation: string | null };
  created_at: string;
  read_at: string | null;
}

/** Roles that work issues: notified when nobody specific owns the issue. */
const WORKING_ROLES = ["admin", "agent"] as const;
const NOTIFIABLE_ROLES = ["admin", "agent", "collaborator"] as const;

async function activeUsers(tx: Tx, membershipIds: string[], roles: readonly string[]): Promise<string[]> {
  if (!membershipIds.length) return [];
  const rows = await tx.select({ userId: schema.memberships.userId }).from(schema.memberships)
    .where(and(inArray(schema.memberships.id, membershipIds), eq(schema.memberships.status, "active"), inArray(schema.memberships.role, [...roles] as never)));
  return rows.map((r) => r.userId);
}

/** Who hears about an issue's SLA: assignee → team → admins and agents. */
export async function slaRecipients(tx: Tx, issue: { assigneeMembershipId: string | null; teamId: string | null }): Promise<string[]> {
  if (issue.assigneeMembershipId) {
    const u = await activeUsers(tx, [issue.assigneeMembershipId], NOTIFIABLE_ROLES);
    if (u.length) return u;
  }
  if (issue.teamId) {
    const team = await tx.select({ id: schema.teamMembers.membershipId }).from(schema.teamMembers).where(eq(schema.teamMembers.teamId, issue.teamId));
    const u = await activeUsers(tx, team.map((t) => t.id), NOTIFIABLE_ROLES);
    if (u.length) return [...new Set(u)].sort();
  }
  const all = await tx.select({ userId: schema.memberships.userId }).from(schema.memberships)
    .where(and(eq(schema.memberships.status, "active"), inArray(schema.memberships.role, [...WORKING_ROLES] as never)));
  return [...new Set(all.map((r) => r.userId))].sort();
}

/**
 * Consumer of `sla.warning` / `sla.breached` (outbox → queue `notify`). Idempotent: one row per (recipient, timer,
 * type) — a replayed job inserts nothing and announces nothing. Returns how many notifications were created.
 */
export async function notifySlaEvent(db: Db, ev: { workspaceId: string; type: string; payload: Record<string, unknown> }): Promise<number> {
  if (ev.type !== "sla.warning" && ev.type !== "sla.breached") return 0;
  const type: NotificationType = ev.type;
  const issueId = String(ev.payload.issue_id ?? "");
  const targetId = String(ev.payload.target_id ?? "");
  if (!issueId || !targetId) return 0;
  const metric = SLA_METRICS.includes(ev.payload.metric as SlaMetric) ? (ev.payload.metric as SlaMetric) : null;
  const dueAt = typeof ev.payload.due_at === "string" ? ev.payload.due_at : null;
  return withWorkspace(db, { workspaceId: ev.workspaceId }, async (tx) => {
    const [issue] = await tx.select({ id: schema.issues.id, statusCategory: schema.issues.statusCategory, assigneeMembershipId: schema.issues.assigneeMembershipId, teamId: schema.issues.teamId })
      .from(schema.issues).where(eq(schema.issues.id, issueId));
    if (!issue || issue.statusCategory === "ignored") return 0;
    const users = await slaRecipients(tx, issue);
    const created: { id: string; user_id: string }[] = [];
    for (const userId of users) {
      // No RETURNING: the worker has no user context, and returned rows would have to pass the personal SELECT policy.
      const id = newId("notification");
      const r = await tx.insert(schema.notifications).values({
        id, workspaceId: ev.workspaceId, userId, type, issueId,
        data: { metric, due_at: dueAt, target_id: targetId }, dedupeKey: `${type}:${targetId}`,
      }).onConflictDoNothing();
      if (r.rowCount) created.push({ id, user_id: userId });
    }
    // Open apps refresh their bell (realtime forwards the type and issue id only; each member then reads only their own
    // rows). The email consumer (ADR-048) takes the new rows from the same event.
    if (created.length) await tx.insert(schema.outbox).values({ workspaceId: ev.workspaceId, type: "notification.created", payload: { issue_id: issueId, notifications: created } });
    return created.length;
  });
}

/** Assignments by these built-in automations (ADR-050) are announced with their name; others are not trusted. */
const AUTOMATIONS = ["round_robin"] as const;

/**
 * Consumer of `issue.assigned` (outbox → queue `notify`; T-404c, FR-3.4, ADR-051): one "assigned to you" row for the
 * new assignee — unless they assigned it to themselves, they are no longer an active member who works issues, the issue
 * has been reassigned or unassigned since (only the current assignment is announced), or it is ignored. Idempotent per
 * assignment (the timeline event id). The email and Slack consumers take the row from `notification.created`.
 */
export async function notifyAssignment(db: Db, ev: { workspaceId: string; type: string; payload: Record<string, unknown> }): Promise<number> {
  if (ev.type !== "issue.assigned") return 0;
  const issueId = String(ev.payload.issue_id ?? "");
  const to = String(ev.payload.to ?? "");
  const eventId = Number(ev.payload.event_id);
  if (!isId(issueId, "issue") || !isId(to, "membership") || !Number.isSafeInteger(eventId) || eventId < 1) return 0;
  const actorType = String(ev.payload.actor_type ?? "");
  const actorId = typeof ev.payload.actor_id === "string" ? ev.payload.actor_id : null;
  const automation = AUTOMATIONS.find((a) => a === ev.payload.automation) ?? null;
  return withWorkspace(db, { workspaceId: ev.workspaceId }, async (tx) => {
    const [issue] = await tx.select({ statusCategory: schema.issues.statusCategory, assigneeMembershipId: schema.issues.assigneeMembershipId })
      .from(schema.issues).where(eq(schema.issues.id, issueId));
    if (!issue || issue.statusCategory === "ignored" || issue.assigneeMembershipId !== to) return 0;
    const [userId] = await activeUsers(tx, [to], NOTIFIABLE_ROLES);
    if (!userId) return 0;
    if (actorType === "user" && actorId === userId) return 0; // you know you took it
    let by: string | null = null;
    if (actorType === "user" && actorId) {
      const [u] = await tx.select({ name: schema.users.name, email: schema.users.email }).from(schema.users).where(eq(schema.users.id, actorId));
      by = (u?.name.trim() || u?.email || "").slice(0, 120) || null;
    }
    const id = newId("notification");
    const r = await tx.insert(schema.notifications).values({
      id, workspaceId: ev.workspaceId, userId, type: "issue.assigned", issueId,
      data: { by, automation, actor_type: actorType.slice(0, 20) }, dedupeKey: `issue.assigned:${eventId}`,
    }).onConflictDoNothing();
    if (!r.rowCount) return 0;
    await tx.insert(schema.outbox).values({ workspaceId: ev.workspaceId, type: "notification.created", payload: { issue_id: issueId, notifications: [{ id, user_id: userId }] } });
    return 1;
  });
}

function requireUser(ctx: MemberContext): string {
  if (!ctx.userId) throw new AppError("forbidden", "Notifications belong to people; API tokens cannot read them");
  return ctx.userId;
}

export const NOTIFICATIONS_PAGE = 30;

async function preferencesDto(tx: Tx, workspaceId: string, userId: string) {
  const p = await preferencesOf(tx, workspaceId, userId);
  const [u] = await tx.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, userId));
  const [slack] = await tx.select({ id: schema.channelConnections.id }).from(schema.channelConnections)
    .where(and(eq(schema.channelConnections.kind, "slack"), eq(schema.channelConnections.status, "active"))).limit(1);
  return { email_sla: p.emailSla, slack_sla: p.slackSla, email: u?.email ?? "", slack_connected: !!slack };
}

export function createNotificationsService(db: Db) {
  return {
    /** Your notifications, newest first (keyset on the ULID id), and how many are unread. */
    list: (ctx: MemberContext, q: { unread?: boolean | undefined; cursor?: string | undefined; limit?: number | undefined }) => withWorkspace(db, ctx, async (tx) => {
      const userId = requireUser(ctx);
      const n = schema.notifications;
      const limit = q.limit ?? NOTIFICATIONS_PAGE;
      const rows = await tx.select({ n, issueTitle: schema.issues.title, number: schema.issues.number, prefix: schema.workspaces.issuePrefix })
        .from(n).innerJoin(schema.issues, eq(schema.issues.id, n.issueId)).innerJoin(schema.workspaces, eq(schema.workspaces.id, n.workspaceId))
        .where(and(eq(n.userId, userId), q.unread ? isNull(n.readAt) : undefined, q.cursor ? lt(n.id, q.cursor) : undefined, ne(schema.issues.statusCategory, "ignored")))
        .orderBy(desc(n.id)).limit(limit + 1);
      const [count] = await tx.select({ c: sql<number>`count(*)::int` }).from(n).innerJoin(schema.issues, eq(schema.issues.id, n.issueId))
        .where(and(eq(n.userId, userId), isNull(n.readAt), ne(schema.issues.statusCategory, "ignored")));
      const page = rows.slice(0, limit);
      return {
        data: page.map(({ n: r, issueTitle, number, prefix }): NotificationDto => ({
          id: r.id, type: r.type, issue: { id: r.issueId, key: `${prefix}-${number}`, title: issueTitle },
          data: {
            metric: (r.data.metric as SlaMetric | undefined) ?? null, due_at: (r.data.due_at as string | undefined) ?? null,
            by: typeof r.data.by === "string" ? r.data.by : null, automation: typeof r.data.automation === "string" ? r.data.automation : null,
          },
          created_at: r.createdAt.toISOString(), read_at: r.readAt?.toISOString() ?? null,
        })),
        unread_count: count?.c ?? 0,
        next_cursor: rows.length > limit ? page[page.length - 1]!.n.id : null,
      };
    }),
    /** Your delivery choices in this workspace (created with defaults on first read), and whether Slack is connected. */
    preferences: (ctx: MemberContext) => withWorkspace(db, ctx, async (tx) => preferencesDto(tx, ctx.workspaceId, requireUser(ctx))),
    setPreferences: (ctx: MemberContext, input: { email_sla?: boolean | undefined; slack_sla?: boolean | undefined }) => withWorkspace(db, ctx, async (tx) => {
      const userId = requireUser(ctx);
      await preferencesOf(tx, ctx.workspaceId, userId);
      const p = schema.notificationPreferences;
      await tx.update(p).set({
        ...(input.email_sla === undefined ? {} : { emailSla: input.email_sla }),
        ...(input.slack_sla === undefined ? {} : { slackSla: input.slack_sla }),
        updatedAt: new Date(),
      }).where(and(eq(p.workspaceId, ctx.workspaceId), eq(p.userId, userId)));
      return preferencesDto(tx, ctx.workspaceId, userId);
    }),
    /** Marks the given notifications (or all of yours) read. Others' ids are silently out of reach (RLS). */
    markRead: (ctx: MemberContext, input: { ids?: string[] | undefined; all?: boolean | undefined }) => withWorkspace(db, ctx, async (tx) => {
      const userId = requireUser(ctx);
      const n = schema.notifications;
      if (!input.all && !input.ids?.length) return { updated: 0 };
      const r = await tx.update(n).set({ readAt: new Date() })
        .where(and(eq(n.userId, userId), isNull(n.readAt), input.all ? undefined : inArray(n.id, input.ids!)));
      return { updated: r.rowCount ?? 0 };
    }),
  };
}
