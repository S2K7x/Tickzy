import { and, eq, inArray } from "drizzle-orm";
import { SLA_METRIC_LABEL } from "@tickzy/shared/sla";
import { schema, type Tx } from "@tickzy/db";
import { randomBase32 } from "../../lib/tokens.ts";

/**
 * What every outside delivery of a notification (email ADR-048, Slack ADR-049) checks first, in a transaction run as
 * the recipient: the row (locked, so concurrent jobs for one notification run one after another), whether this
 * channel already claimed it, whether it was read in the app, whether the recipient still works here, their choice for
 * this channel, and whether the issue was ignored since.
 */
export type SkipReason = "gone" | "already" | "read" | "inactive" | "opted_out" | "ignored";

/** Roles that receive SLA notifications (ADR-047); a member who changed role or left since gets nothing outside the app. */
const RECEIVING_ROLES = ["admin", "agent", "collaborator"] as const;

/** The member's row for this workspace, created with defaults (all on) and its unsubscribe token on first use. */
export async function preferencesOf(tx: Tx, workspaceId: string, userId: string) {
  await tx.insert(schema.notificationPreferences).values({ workspaceId, userId, unsubscribeToken: randomBase32(20) }).onConflictDoNothing();
  const [p] = await tx.select().from(schema.notificationPreferences)
    .where(and(eq(schema.notificationPreferences.workspaceId, workspaceId), eq(schema.notificationPreferences.userId, userId)));
  return p!;
}

const CLAIM = { email: schema.notifications.emailedAt, slack: schema.notifications.slackSentAt } as const;

export async function deliverable(tx: Tx, job: { workspaceId: string; notificationId: string; userId: string }, channel: "email" | "slack") {
  const n = schema.notifications;
  const [row] = await tx.select().from(n).where(and(eq(n.id, job.notificationId), eq(n.userId, job.userId))).for("update");
  if (!row) return "gone" as const;
  if ((channel === "email" ? row.emailedAt : row.slackSentAt) !== null) return "already" as const;
  if (row.readAt) return "read" as const; // already seen in the app: no need to send it elsewhere
  const [member] = await tx.select({ id: schema.memberships.id }).from(schema.memberships).where(and(eq(schema.memberships.userId, job.userId),
    eq(schema.memberships.status, "active"), inArray(schema.memberships.role, [...RECEIVING_ROLES] as never)));
  if (!member) return "inactive" as const;
  const prefs = await preferencesOf(tx, job.workspaceId, job.userId);
  if (!(channel === "email" ? prefs.emailSla : prefs.slackSla)) return "opted_out" as const;
  const [issue] = await tx.select({ title: schema.issues.title, number: schema.issues.number, statusCategory: schema.issues.statusCategory, prefix: schema.workspaces.issuePrefix, workspace: schema.workspaces.name })
    .from(schema.issues).innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.issues.workspaceId)).where(eq(schema.issues.id, row.issueId));
  if (!issue || issue.statusCategory === "ignored") return "ignored" as const;
  const [user] = await tx.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, job.userId));
  if (!user) return "gone" as const;
  return { row, prefs, issue, user, key: `${issue.prefix}-${issue.number}`, claim: CLAIM[channel] };
}

/** "2026-12-09 14:00 UTC" from an ISO timestamp. */
export const when = (iso: string | null) => (iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : null);

/** Headline and one-line detail of any notification, shared by email and Slack. */
export function describeNotification(row: { type: string; data: Record<string, unknown> }) {
  if (row.type !== "issue.assigned") return describeSla(row);
  const by = typeof row.data.by === "string" && row.data.by ? row.data.by : null;
  const detail = row.data.automation === "round_robin" ? "The team's round-robin assigned this issue to you."
    : by ? `${by} assigned this issue to you.` : "This issue was assigned to you.";
  return { breached: false, headline: "Assigned to you", detail };
}

/** Headline and one-line detail of an SLA notification, shared by email and Slack. */
export function describeSla(row: { type: string; data: Record<string, unknown> }) {
  const metric = SLA_METRIC_LABEL[String(row.data.metric)] ?? "target";
  const due = when(typeof row.data.due_at === "string" ? row.data.due_at : null);
  const breached = row.type === "sla.breached";
  return {
    breached,
    headline: breached ? `SLA breached · ${metric}` : `SLA due soon · ${metric}`,
    detail: breached ? `The ${metric} target${due ? ` was due ${due}` : " has passed"}.` : `The ${metric} target is due${due ? ` ${due}` : " soon"}.`,
  };
}
