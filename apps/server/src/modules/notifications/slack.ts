import { and, eq, sql } from "drizzle-orm";
import { isId } from "@tickzy/shared";
import { schema, withWorkspace, type Db, type Tx } from "@tickzy/db";
import { SlackApiError, type SlackApi } from "../../lib/slack-api.ts";
import { connectionContext, type Vault } from "../../lib/vault.ts";
import { escapeSlack } from "../slack/delivery-adapter.ts";
import { deliverable, describeNotification, describeSla, when, type SkipReason } from "./deliverable.ts";

/**
 * SLA notifications in Slack (T-402b-3b, FR-5.4, ADR-049), on top of the in-app rows (ADR-047):
 *  - a direct message from the Tickzy app to each recipient's own Slack account — found by their Tickzy account email
 *    in the connected Slack workspace only (same team, a person, not deleted, not an external "stranger") — unless they
 *    turned Slack off for this workspace. Claimed on the row (`slack_sent_at`) like the email (ADR-048).
 *  - one short notice per announcement in the issue's internal triage thread (ADR-041), re-checking at post time that
 *    the channel is still not shared (leak guard). No customer text: headline and deadline only.
 */
export interface SlackNotifyDeps { db: Db; api: SlackApi; vault: Vault; appOrigin: string }
export type SlackDmOutcome = "sent" | SkipReason | "no_slack" | "no_slack_user" | "refused";
export type SlackNoticeOutcome = "posted" | "skipped" | "no_thread" | "already" | "ignored";

/** The workspace's active Slack connection and its bot token, or null. */
async function slackOf(tx: Tx, vault: Vault) {
  const [conn] = await tx.select().from(schema.channelConnections)
    .where(and(eq(schema.channelConnections.kind, "slack"), eq(schema.channelConnections.status, "active"))).limit(1);
  if (!conn?.credentialsEnc || !conn.externalTenantId) return null;
  const { bot_token: token } = JSON.parse(vault.open(conn.credentialsEnc, connectionContext(conn.workspaceId, conn.id))) as { bot_token: string };
  return { token, teamId: conn.externalTenantId };
}

/** Slack errors retrying cannot fix: recorded, not retried. Rate limits and network errors throw (the job retries). */
const permanent = (err: unknown): err is SlackApiError => err instanceof SlackApiError && err.error !== "ratelimited";

export async function sendNotificationDm(deps: SlackNotifyDeps, job: { workspaceId: string; notificationId: string; userId: string }): Promise<SlackDmOutcome> {
  if (!isId(job.userId, "user") || !isId(job.notificationId, "notification")) return "gone";
  const origin = deps.appOrigin.replace(/\/+$/, "");
  return withWorkspace(deps.db, { workspaceId: job.workspaceId, userId: job.userId }, async (tx) => {
    const d = await deliverable(tx, job, "slack");
    if (typeof d === "string") return d;
    const slack = await slackOf(tx, deps.vault);
    if (!slack) return "no_slack";
    let target: string;
    try {
      const u = await deps.api.usersLookupByEmail(slack.token, d.user.email);
      // Only the same person in the connected workspace: never a bot, a deactivated account or someone from another org.
      if (!u || u.teamId !== slack.teamId || u.isBot || u.deleted || u.isStranger || u.email !== d.user.email.toLowerCase()) return "no_slack_user";
      target = u.id;
    } catch (err) {
      if (permanent(err)) return "refused";
      throw err;
    }
    // Claimed in the same transaction: a failed post rolls it back (retry); a refused one keeps it (no retry storm).
    await tx.update(schema.notifications).set({ slackSentAt: sql`now()` }).where(eq(schema.notifications.id, d.row.id));
    const { headline, detail } = describeNotification(d.row);
    const text = [
      `*${headline}* — <${origin}/inbox?issue=${encodeURIComponent(d.row.issueId)}|${d.key}> ${escapeSlack(d.issue.title)}`,
      escapeSlack(detail),
      `_In ${escapeSlack(d.issue.workspace)} on Tickzy. Turn these messages off in <${origin}/settings/notifications|Settings › Notifications>._`,
    ].join("\n");
    try {
      await deps.api.postMessage(slack.token, { channel: target, text });
    } catch (err) {
      if (permanent(err)) return "refused";
      throw err;
    }
    return "sent";
  });
}

/** Consumer of `sla.warning` / `sla.breached`: one notice in the issue's triage thread, if it has one. Idempotent. */
export async function postSlaThreadNotice(deps: SlackNotifyDeps, ev: { workspaceId: string; type: string; payload: Record<string, unknown> }): Promise<SlackNoticeOutcome> {
  if (ev.type !== "sla.warning" && ev.type !== "sla.breached") return "ignored";
  const issueId = String(ev.payload.issue_id ?? "");
  const targetId = String(ev.payload.target_id ?? "");
  if (!isId(issueId, "issue") || !targetId || targetId.length > 60) return "ignored";
  const dedupeKey = `${ev.type}:${targetId}`;
  return withWorkspace(deps.db, { workspaceId: ev.workspaceId }, async (tx) => {
    const t = schema.issueSlackThreads;
    // Lock the thread row: concurrent jobs for one issue post one after another, and later ones see the notice row.
    const [thread] = await tx.select().from(t).where(and(eq(t.issueId, issueId), eq(t.state, "posted"))).for("update");
    if (!thread?.threadTs) return "no_thread";
    const [done] = await tx.select({ k: schema.issueSlackNotices.dedupeKey }).from(schema.issueSlackNotices).where(eq(schema.issueSlackNotices.dedupeKey, dedupeKey));
    if (done) return "already";
    const [issue] = await tx.select({ statusCategory: schema.issues.statusCategory }).from(schema.issues).where(eq(schema.issues.id, issueId));
    if (!issue || issue.statusCategory === "ignored") return "ignored";
    const slack = await slackOf(tx, deps.vault);
    if (!slack) return "no_thread";
    const record = (v: { state: "posted"; messageTs: string } | { state: "skipped"; detail: string }) =>
      tx.insert(schema.issueSlackNotices).values({ workspaceId: ev.workspaceId, issueId, dedupeKey, ...v });
    try {
      // Leak guard at post time (ADR-041): the triage channel may have been shared since the thread was started.
      const info = await deps.api.conversationsInfo(slack.token, thread.channelId);
      const reason = info.shared ? "The triage channel is shared outside your Slack workspace; nothing was posted."
        : info.archived ? "The triage channel is archived." : !info.member ? "Tickzy is not in the triage channel." : null;
      if (reason) { await record({ state: "skipped", detail: reason }); return "skipped"; }
      const { headline, breached } = describeSla({ type: ev.type, data: ev.payload });
      const due = when(typeof ev.payload.due_at === "string" ? ev.payload.due_at : null);
      const text = `${breached ? ":rotating_light:" : ":alarm_clock:"} *${headline}*${due ? ` — ${breached ? "was due" : "due"} ${escapeSlack(due)}` : ""}`;
      const posted = await deps.api.postMessage(slack.token, { channel: thread.channelId, thread_ts: thread.threadTs, text });
      await record({ state: "posted", messageTs: posted.ts });
      return "posted";
    } catch (err) {
      if (permanent(err)) { await record({ state: "skipped", detail: `Slack refused: ${err.error}`.slice(0, 300) }); return "skipped"; }
      throw err;
    }
  });
}
