import { randomBytes } from "node:crypto";
import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { schema, withWorkspace, type Db } from "@tickzy/db";
import { issueKey } from "../issues/domain.ts";
import { SlackApiError, type SlackApi } from "../../lib/slack-api.ts";
import { connectionContext, type Vault } from "../../lib/vault.ts";
import { escapeSlack } from "./delivery-adapter.ts";

/**
 * Internal triage thread for a new issue (T-307, ADR-041): one top-level post in the workspace's triage channel,
 * only after Slack confirms the channel is not shared, not archived and the bot is in it. Claimed in
 * `issue_slack_threads` first, so an issue never gets two threads from concurrent jobs.
 */
export type TriageOutcome = "posted" | "skipped" | "no_triage_channel" | "already";
const RECLAIM_AFTER_MS = 2 * 60_000;

export async function postTriageThread(
  deps: { db: Db; api: SlackApi; vault: Vault; appOrigin: string; now?: () => number },
  job: { workspaceId: string; issueId: string },
): Promise<TriageOutcome> {
  const ctx = { workspaceId: job.workspaceId };
  const now = new Date((deps.now ?? Date.now)());
  // 1. Find the triage channel and claim the issue's thread (one transaction).
  const claim = await withWorkspace(deps.db, ctx, async (tx) => {
    const [conn] = await tx.select().from(schema.channelConnections)
      .where(and(eq(schema.channelConnections.kind, "slack"), eq(schema.channelConnections.status, "active"))).limit(1);
    if (!conn?.credentialsEnc) return null;
    const [endpoint] = await tx.select().from(schema.channelEndpoints).where(and(eq(schema.channelEndpoints.connectionId, conn.id),
      eq(schema.channelEndpoints.kind, "slack_channel"), eq(schema.channelEndpoints.endpointType, "triage"), eq(schema.channelEndpoints.status, "active")))
      .orderBy(asc(schema.channelEndpoints.createdAt)).limit(1);
    if (!endpoint) return null;
    await tx.insert(schema.issueSlackThreads).values({ workspaceId: job.workspaceId, issueId: job.issueId, endpointId: endpoint.id, channelId: endpoint.externalId, state: "posting", claimedAt: now })
      .onConflictDoNothing();
    // Atomic claim: only an unclaimed row (or one whose claimer died > 2 minutes ago) can be taken. Under concurrency
    // the second UPDATE waits for the first to commit, re-checks the condition and matches nothing.
    const [claimed] = await tx.update(schema.issueSlackThreads).set({ claimToken: randomBytes(16).toString("hex"), claimedAt: now })
      .where(and(eq(schema.issueSlackThreads.issueId, job.issueId), eq(schema.issueSlackThreads.state, "posting"),
        or(isNull(schema.issueSlackThreads.claimToken), lt(schema.issueSlackThreads.claimedAt, new Date(now.getTime() - RECLAIM_AFTER_MS)))))
      .returning();
    if (!claimed) return "already" as const;
    const [issue] = await tx.select().from(schema.issues).where(eq(schema.issues.id, job.issueId));
    const [ws] = await tx.select({ prefix: schema.workspaces.issuePrefix }).from(schema.workspaces).limit(1);
    const [first] = await tx.select({ text: schema.messages.bodyText }).from(schema.messages)
      .where(and(eq(schema.messages.issueId, job.issueId), isNull(schema.messages.deletedAt), eq(schema.messages.visibility, "public"))).orderBy(asc(schema.messages.createdAt)).limit(1);
    const [requester] = issue?.requesterContactId ? await tx.select({ name: schema.contacts.name }).from(schema.contacts).where(eq(schema.contacts.id, issue.requesterContactId)) : [];
    const [account] = issue?.accountId ? await tx.select({ name: schema.accounts.name }).from(schema.accounts).where(eq(schema.accounts.id, issue.accountId)) : [];
    return { conn, endpoint, issue, key: issue && ws ? issueKey(ws.prefix, issue.number) : "", excerpt: first?.text ?? "", requester: requester?.name ?? "", account: account?.name ?? "" };
  });
  if (claim === null) return "no_triage_channel";
  if (claim === "already" || !claim.issue) return "already";

  const finish = (set: Partial<typeof schema.issueSlackThreads.$inferInsert>) => withWorkspace(deps.db, ctx, (tx) =>
    tx.update(schema.issueSlackThreads).set(set).where(and(eq(schema.issueSlackThreads.issueId, job.issueId), sql`${schema.issueSlackThreads.state} = 'posting'`)));
  const { bot_token: token } = JSON.parse(deps.vault.open(claim.conn.credentialsEnc!, connectionContext(claim.conn.workspaceId, claim.conn.id))) as { bot_token: string };

  // 2. Leak guard at post time (ADR-041): never into a channel shared with anyone outside the workspace.
  try {
    const info = await deps.api.conversationsInfo(token, claim.endpoint.externalId);
    const reason = info.shared ? "The triage channel is shared outside your Slack workspace; nothing was posted."
      : info.archived ? "The triage channel is archived." : !info.member ? "Tickzy is not in the triage channel." : null;
    if (reason) { await finish({ state: "skipped", detail: reason }); return "skipped"; }
  } catch (err) {
    if (err instanceof SlackApiError && err.error !== "ratelimited") { await finish({ state: "skipped", detail: `Slack refused: ${err.error}` }); return "skipped"; }
    throw err;
  }

  // 3. Post the summary.
  const link = `${deps.appOrigin.replace(/\/+$/, "")}/inbox?issue=${encodeURIComponent(claim.key)}`;
  const who = [claim.requester, claim.account && `(${claim.account})`].filter(Boolean).join(" ");
  const excerpt = claim.excerpt.length > 500 ? `${claim.excerpt.slice(0, 497)}…` : claim.excerpt;
  const text = [
    `*New issue <${link}|${claim.key}>*${who ? ` · from ${escapeSlack(who)}` : ""} · via ${claim.issue.channelKind}`,
    `*${escapeSlack(claim.issue.title)}*`,
    ...(excerpt ? [excerpt.split("\n").map((l) => `> ${escapeSlack(l)}`).join("\n")] : []),
    "_Reply in this thread to add an internal note (never shown to the customer)._",
  ].join("\n");
  try {
    const posted = await deps.api.postMessage(token, { channel: claim.endpoint.externalId, text });
    await finish({ state: "posted", threadTs: posted.ts, postedAt: new Date() });
    return "posted";
  } catch (err) {
    if (err instanceof SlackApiError && err.error !== "ratelimited") { await finish({ state: "skipped", detail: `Slack refused: ${err.error}` }); return "skipped"; }
    throw err;
  }
}
