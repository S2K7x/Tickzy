import { and, eq, inArray, sql } from "drizzle-orm";
import { isId } from "@tickzy/shared";
import { SLA_METRIC_LABEL } from "@tickzy/shared/sla";
import { schema, withWorkspace, type Db, type Tx } from "@tickzy/db";
import type { EmailTransport } from "../../lib/email.ts";
import { randomBase32 } from "../../lib/tokens.ts";

/**
 * SLA notification emails (T-402b-3a, FR-5.4, ADR-048). The in-app rows (ADR-047) are the source: every new row is
 * also emailed to its recipient unless they turned SLA emails off for that workspace. Each email is claimed on its
 * row (`emailed_at`, under a row lock) inside the transaction that sends it, so a retried job never emails twice.
 * The worker works as the recipient (app.user_id), so it reaches only their notification and preference rows.
 */
export type EmailOutcome = "sent" | "gone" | "already" | "read" | "inactive" | "opted_out" | "ignored";

/** Roles that receive SLA notifications (ADR-047); a member who changed role or left since gets no email. */
const RECEIVING_ROLES = ["admin", "agent", "collaborator"] as const;

/** The member's row for this workspace, created with defaults (emails on) and its unsubscribe token on first use. */
export async function preferencesOf(tx: Tx, workspaceId: string, userId: string) {
  await tx.insert(schema.notificationPreferences).values({ workspaceId, userId, unsubscribeToken: randomBase32(20) }).onConflictDoNothing();
  const [p] = await tx.select().from(schema.notificationPreferences)
    .where(and(eq(schema.notificationPreferences.workspaceId, workspaceId), eq(schema.notificationPreferences.userId, userId)));
  return p!;
}

const when = (iso: string | null) => (iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : null);

export async function sendNotificationEmail(db: Db, email: EmailTransport, job: { workspaceId: string; notificationId: string; userId: string; appOrigin: string }): Promise<EmailOutcome> {
  if (!isId(job.userId, "user") || !isId(job.notificationId, "notification")) return "gone";
  return withWorkspace(db, { workspaceId: job.workspaceId, userId: job.userId }, async (tx) => {
    const n = schema.notifications;
    // Row lock: concurrent jobs for one notification run one after another; later ones see emailed_at.
    const [row] = await tx.select().from(n).where(and(eq(n.id, job.notificationId), eq(n.userId, job.userId))).for("update");
    if (!row) return "gone";
    if (row.emailedAt) return "already";
    if (row.readAt) return "read"; // already seen in the app: no need to email it
    const [member] = await tx.select({ id: schema.memberships.id }).from(schema.memberships).where(and(eq(schema.memberships.userId, job.userId),
      eq(schema.memberships.status, "active"), inArray(schema.memberships.role, [...RECEIVING_ROLES] as never)));
    if (!member) return "inactive";
    const prefs = await preferencesOf(tx, job.workspaceId, job.userId);
    if (!prefs.emailSla) return "opted_out";
    const [issue] = await tx.select({ title: schema.issues.title, number: schema.issues.number, statusCategory: schema.issues.statusCategory, prefix: schema.workspaces.issuePrefix, workspace: schema.workspaces.name })
      .from(schema.issues).innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.issues.workspaceId)).where(eq(schema.issues.id, row.issueId));
    if (!issue || issue.statusCategory === "ignored") return "ignored";
    const [user] = await tx.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, job.userId));
    if (!user) return "gone";
    await tx.update(n).set({ emailedAt: sql`now()` }).where(eq(n.id, row.id));

    const metric = SLA_METRIC_LABEL[String(row.data.metric)] ?? "target";
    const key = `${issue.prefix}-${issue.number}`;
    const due = when(typeof row.data.due_at === "string" ? row.data.due_at : null);
    const headline = row.type === "sla.breached" ? `SLA breached · ${metric}` : `SLA due soon · ${metric}`;
    const detail = row.type === "sla.breached"
      ? `The ${metric} target${due ? ` was due ${due}` : " has passed"}.`
      : `The ${metric} target is due${due ? ` ${due}` : " soon"}.`;
    // The unsubscribe token goes in the URL fragment: it never reaches server logs or Referer headers.
    const unsubscribe = `${job.appOrigin}/unsubscribe#w=${encodeURIComponent(job.workspaceId)}&t=${prefs.unsubscribeToken}`;
    // Sent inside the transaction: if sending fails, the claim rolls back and the job's retry tries again.
    await email.send({
      to: user.email,
      subject: `[${key}] ${headline}`,
      text: `${headline}\n\n${key}: ${issue.title}\n${detail}\n\nOpen the issue: ${job.appOrigin}/inbox?issue=${row.issueId}\n\n` +
        `You get this email because you work on this issue in ${issue.workspace} on Tickzy.\n` +
        `Change notification emails: ${job.appOrigin}/settings/notifications\n` +
        `Stop SLA emails from ${issue.workspace}: ${unsubscribe}\n`,
    });
    return "sent";
  });
}

/** Unsubscribe link (no sign-in): turns SLA emails off for the token's owner in that workspace. False if unknown. */
export async function unsubscribeSlaEmails(db: Db, workspaceId: string, token: string): Promise<boolean> {
  if (!isId(workspaceId, "workspace") || !/^[a-z2-7]{32}$/.test(token)) return false;
  const r = await db.execute(sql`SELECT notification_unsubscribe(${workspaceId}, ${token}) AS ok`);
  return (r.rows[0] as { ok: boolean } | undefined)?.ok === true;
}
