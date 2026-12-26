import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { newId } from "@tickzy/shared";
import { schema, withWorkspace, type Db, type Tx } from "@tickzy/db";
import { forgetAiAnswers } from "../ai/answers.ts";
import { slackFilesPrefix } from "../../lib/storage.ts";

/**
 * Erasing Slack data after Slack is disconnected (T-310a, ADR-044, threat model §6.4). A revoked connection gets a
 * 30-day clock; reconnecting the same Slack workspace clears it; when it runs out, everything Tickzy obtained from
 * that Slack workspace is erased while the team's own records (issues, replies written in Tickzy) stay.
 */
export const SLACK_ERASE_GRACE_DAYS = 30;
export const ERASED_TITLE = "Slack conversation (content removed)";

type Connection = typeof schema.channelConnections.$inferSelect;

/** Forget members' own Slack tokens (ADR-056): all of a connection's, or those Slack reports revoked. */
export async function forgetMemberSlackAccounts(tx: Tx, connectionId: string, revoked?: { slackUserIds: string[]; before: Date }): Promise<{ userId: string; slackUserId: string }[]> {
  const ids = revoked ? sql`ARRAY[${sql.join(revoked.slackUserIds.map((u) => sql`${u}`), sql`, `)}]::text[]` : sql`NULL::text[]`;
  const res = await tx.execute(sql`SELECT user_id, slack_user_id FROM forget_member_slack_accounts(${connectionId}, ${ids}, ${revoked?.before.toISOString() ?? null}::timestamptz)`);
  return res.rows.map((r) => ({ userId: String(r.user_id), slackUserId: String(r.slack_user_id) }));
}

/** Revoke a Slack connection (uninstall, token revoked, admin disconnect): forget the token, disable channels, start the clock. */
export async function revokeSlackConnection(tx: Tx, connectionId: string): Promise<void> {
  await tx.update(schema.channelConnections).set({
    status: "revoked", credentialsEnc: null, updatedAt: new Date(), revokedAt: sql`now()`,
    eraseAfter: sql`now() + make_interval(days => ${SLACK_ERASE_GRACE_DAYS})`,
  }).where(eq(schema.channelConnections.id, connectionId));
  await tx.update(schema.channelEndpoints).set({ status: "disabled", updatedAt: new Date() }).where(eq(schema.channelEndpoints.connectionId, connectionId));
  await forgetMemberSlackAccounts(tx, connectionId);
}

/** Revoked Slack connections of this workspace whose data is not erased yet (shown in Settings). */
export async function pendingErasures(tx: Tx): Promise<Connection[]> {
  return tx.select().from(schema.channelConnections).where(and(eq(schema.channelConnections.kind, "slack"),
    eq(schema.channelConnections.status, "revoked"), isNull(schema.channelConnections.erasedAt)));
}

export interface ErasureResult { messages: number; issues: number; contacts: number; identities: number; channels: number; events: number }

/**
 * Erase one revoked connection's Slack data inside the caller's tenant transaction. Returns null when there is
 * nothing to do (not revoked, already erased, or reconnected meanwhile). The row lock makes concurrent runs safe.
 */
export async function eraseSlackConnection(tx: Tx, workspaceId: string, connectionId: string, actor: { type: "system" | "user" | "api_token"; id: string | null }): Promise<ErasureResult | null> {
  const [conn] = await tx.select().from(schema.channelConnections).where(eq(schema.channelConnections.id, connectionId)).for("update");
  if (!conn || conn.kind !== "slack" || conn.status !== "revoked" || conn.erasedAt) return null;
  const endpoints = await tx.select().from(schema.channelEndpoints).where(eq(schema.channelEndpoints.connectionId, conn.id));
  const channels = endpoints.map((e) => e.externalId);

  // 1. Messages obtained from Slack in this connection's channels (customer messages, team replies and triage notes written in Slack).
  const erased = channels.length
    ? await tx.update(schema.messages).set({ bodyText: "", bodyAst: null, meta: { erased: "slack_disconnected" }, deletedAt: sql`coalesce(${schema.messages.deletedAt}, now())` })
      .where(and(eq(schema.messages.source, "slack"), inArray(sql`split_part(${schema.messages.externalId}, ':', 1)`, channels), sql`NOT (${schema.messages.meta} ? 'erased')`))
      .returning({ id: schema.messages.id, issueId: schema.messages.issueId, authorType: schema.messages.authorType, authorId: schema.messages.authorId })
    : [];

  // Their files: rows now, the bytes by the worker after this commits (everything under the connection's prefix, ADR-036).
  if (channels.length) {
    await tx.delete(schema.attachments).where(inArray(schema.attachments.messageId, tx.select({ id: schema.messages.id }).from(schema.messages)
      .where(and(eq(schema.messages.source, "slack"), inArray(sql`split_part(${schema.messages.externalId}, ':', 1)`, channels)))));
  }
  await tx.insert(schema.outbox).values({ workspaceId, type: "attachment.purge_requested", payload: { prefix: slackFilesPrefix(workspaceId, conn.id) } });

  // What the AI answered about these messages (ADR-060).
  if (channels.length) {
    await forgetAiAnswers(tx, sql`SELECT id FROM messages WHERE source = 'slack' AND split_part(external_id, ':', 1) IN (${sql.join(channels.map((c) => sql`${c}`), sql`, `)})`);
  }

  // Replies the team wrote in Tickzy stay; the Slack user id they were posted as (ADR-056) goes.
  if (endpoints.length) {
    await tx.update(schema.messages).set({ meta: sql`${schema.messages.meta} #- '{slack_sender,user_id}'` })
      .where(and(sql`${schema.messages.meta} -> 'slack_sender' ? 'user_id'`, inArray(schema.messages.conversationId,
        tx.select({ id: schema.conversations.id }).from(schema.conversations).where(inArray(schema.conversations.endpointId, endpoints.map((e) => e.id))))));
  }

  // 2. Titles of issues opened from Slack (taken from the first message), and the old title in their history.
  const holders = [...new Set(erased.map((m) => m.issueId).filter((i): i is string => !!i))];
  // An issue whose Slack messages moved to another one by a merge still has its title from them (ADR-055).
  const touched = holders.length ? (await tx.execute(sql`WITH RECURSIVE t AS (
      SELECT id FROM issues WHERE id IN (${sql.join(holders.map((h) => sql`${h}`), sql`, `)})
      UNION SELECT i.id FROM issues i JOIN t ON i.merged_into_issue_id = t.id) SELECT id FROM t`)).rows.map((r) => String(r.id)) : [];
  const retitled = touched.length
    ? await tx.update(schema.issues).set({ title: ERASED_TITLE, updatedAt: new Date() })
      .where(and(inArray(schema.issues.id, touched), eq(schema.issues.channelKind, "slack"))).returning({ id: schema.issues.id })
    : [];
  if (retitled.length) await tx.execute(sql`SELECT redact_issue_title_history(${sql`ARRAY[${sql.join(retitled.map((r) => sql`${r.id}`), sql`, `)}]::text[]`})`);

  // 3. Contacts: the Slack identities of the people whose messages were erased (Slack Connect customers belong to
  // other Slack workspaces) and of this Slack workspace's own users; a contact Slack created, and that never wrote
  // elsewhere, loses everything it got from Slack.
  let contacts = 0;
  let identities = 0;
  const authors = [...new Set(erased.filter((m) => m.authorType === "contact" && m.authorId).map((m) => m.authorId!))];
  const team = conn.externalTenantId ? `${conn.externalTenantId.replace(/[\\%_]/g, "\\$&")}:%` : null;
  const slackIds = authors.length || team
    ? await tx.select().from(schema.contactIdentities).where(and(eq(schema.contactIdentities.kind, "slack"), or(
      authors.length ? inArray(schema.contactIdentities.contactId, authors) : undefined,
      team ? sql`${schema.contactIdentities.externalKey} LIKE ${team}` : undefined)))
    : [];
  {
    for (const ident of slackIds) {
      const [contact] = await tx.select().from(schema.contacts).where(eq(schema.contacts.id, ident.contactId));
      await tx.delete(schema.contactIdentities).where(eq(schema.contactIdentities.id, ident.id));
      identities++;
      if (!contact || contact.createdAt.getTime() !== ident.createdAt.getTime()) continue; // existed before Slack linked it
      const [elsewhere] = await tx.select({ id: schema.messages.id }).from(schema.messages)
        .where(and(eq(schema.messages.authorType, "contact"), eq(schema.messages.authorId, contact.id), sql`${schema.messages.source} <> 'slack'`)).limit(1);
      if (elsewhere) continue; // also known from email/widget: keep what Tickzy knows from there
      const rest = await tx.delete(schema.contactIdentities).where(eq(schema.contactIdentities.contactId, contact.id)).returning({ id: schema.contactIdentities.id });
      identities += rest.length;
      await tx.update(schema.contacts).set({ name: "", updatedAt: new Date() }).where(eq(schema.contacts.id, contact.id));
      contacts++;
    }
  }

  // 4. The connection itself: channel names, triage threads, raw events, Slack workspace name/bot/installer.
  for (const e of endpoints) {
    await tx.update(schema.channelEndpoints).set({ name: e.externalId, settings: {}, updatedAt: new Date() }).where(eq(schema.channelEndpoints.id, e.id));
  }
  if (endpoints.length) await tx.delete(schema.issueSlackThreads).where(inArray(schema.issueSlackThreads.endpointId, endpoints.map((e) => e.id)));
  const events = Number((await tx.execute(sql`SELECT erase_connection_inbound_events(${conn.id}) AS n`)).rows[0]?.n ?? 0);
  await tx.update(schema.channelConnections).set({ settings: {}, erasedAt: sql`now()`, updatedAt: new Date() }).where(eq(schema.channelConnections.id, conn.id));

  const result: ErasureResult = { messages: erased.length, issues: retitled.length, contacts, identities, channels: endpoints.length, events };
  await tx.insert(schema.auditLog).values({ id: newId("auditLog"), workspaceId, actorType: actor.type, actorId: actor.id, action: "slack.data_erased",
    targetType: "channel_connection", targetId: conn.id, metadata: { ...result } });
  return result;
}

/** Worker: erase every connection whose grace period is over (cross-tenant lookup returns ids only). */
export async function runDueSlackErasures(db: Db, limit = 20): Promise<number> {
  const due = (await db.execute(sql`SELECT workspace_id, connection_id FROM slack_erasures_due(${limit})`)).rows as { workspace_id: string; connection_id: string }[];
  let done = 0;
  for (const d of due) {
    const r = await withWorkspace(db, { workspaceId: d.workspace_id }, (tx) => eraseSlackConnection(tx, d.workspace_id, d.connection_id, { type: "system", id: null }));
    if (r) done++;
  }
  return done;
}
