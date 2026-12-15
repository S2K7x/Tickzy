import { eq, sql } from "drizzle-orm";
import { isId } from "@tickzy/shared";
import { schema, withWorkspace, type Db } from "@tickzy/db";
import type { EmailTransport } from "../../lib/email.ts";
import { deliverable, describeNotification, type SkipReason } from "./deliverable.ts";

/**
 * SLA notification emails (T-402b-3a, FR-5.4, ADR-048). The in-app rows (ADR-047) are the source: every new row is
 * also emailed to its recipient unless they turned notification emails off for that workspace (the `email_sla` switch also covers assignments, ADR-051). Each email is claimed on its
 * row (`emailed_at`, under a row lock) inside the transaction that sends it, so a retried job never emails twice.
 * The worker works as the recipient (app.user_id), so it reaches only their notification and preference rows.
 */
export type EmailOutcome = "sent" | SkipReason;

export async function sendNotificationEmail(db: Db, email: EmailTransport, job: { workspaceId: string; notificationId: string; userId: string; appOrigin: string }): Promise<EmailOutcome> {
  if (!isId(job.userId, "user") || !isId(job.notificationId, "notification")) return "gone";
  return withWorkspace(db, { workspaceId: job.workspaceId, userId: job.userId }, async (tx) => {
    const d = await deliverable(tx, job, "email");
    if (typeof d === "string") return d;
    await tx.update(schema.notifications).set({ emailedAt: sql`now()` }).where(eq(schema.notifications.id, d.row.id));
    const { headline, detail } = describeNotification(d.row);
    // The unsubscribe token goes in the URL fragment: it never reaches server logs or Referer headers.
    const unsubscribe = `${job.appOrigin}/unsubscribe#w=${encodeURIComponent(job.workspaceId)}&t=${d.prefs.unsubscribeToken}`;
    // Sent inside the transaction: if sending fails, the claim rolls back and the job's retry tries again.
    await email.send({
      to: d.user.email,
      subject: `[${d.key}] ${headline}`,
      text: `${headline}\n\n${d.key}: ${d.issue.title}\n${detail}\n\nOpen the issue: ${job.appOrigin}/inbox?issue=${d.row.issueId}\n\n` +
        `You get this email because you work on this issue in ${d.issue.workspace} on Tickzy.\n` +
        `Change notification emails: ${job.appOrigin}/settings/notifications\n` +
        `Stop notification emails from ${d.issue.workspace}: ${unsubscribe}\n`,
    });
    return "sent";
  });
}

/** Unsubscribe link (no sign-in): turns notification emails off for the token's owner in that workspace. False if unknown. */
export async function unsubscribeSlaEmails(db: Db, workspaceId: string, token: string): Promise<boolean> {
  if (!isId(workspaceId, "workspace") || !/^[a-z2-7]{32}$/.test(token)) return false;
  const r = await db.execute(sql`SELECT notification_unsubscribe(${workspaceId}, ${token}) AS ok`);
  return (r.rows[0] as { ok: boolean } | undefined)?.ok === true;
}
