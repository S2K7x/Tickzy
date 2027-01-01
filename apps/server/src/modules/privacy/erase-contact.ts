import { and, eq, exists, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { AppError, newId } from "@tickzy/shared";
import { schema, type Tx } from "@tickzy/db";
import type { Actor } from "../../http/auth.ts";
import { forgetAiAnswers } from "../ai/answers.ts";

/**
 * Erasing one person (T-608, ADR-064; GDPR art. 17). A customer of the workspace asked to be forgotten:
 * - conversations in which they are the only customer: every text in them goes, the team's replies and notes included,
 *   because those name and quote the person;
 * - conversations shared with other customers: only what this person wrote goes;
 * - titles of their issues, files, AI answers, raw provider events that mention them, chat sessions, identities, name.
 * The issue records stay (dates, status, SLA results) without anything that says who it was. Irreversible.
 */
export const ERASED_PERSON = "contact_erased";
export const ERASED_PERSON_TITLE = "Conversation (content removed)";

export interface ContactErasure { messages: number; files: number; issues: number; identities: number; events: number }

const list = (values: string[]) => sql`ARRAY[${sql.join(values.map((v) => sql`${v}`), sql`, `)}]::text[]`;

export async function eraseContact(tx: Tx, workspaceId: string, contactId: string, actor: Actor | { type: "system"; id: null }): Promise<ContactErasure> {
  // No inbound event of this workspace is processed meanwhile (the processor's own lock, ADR-032): a message that is
  // being recorded is either erased with the rest or arrives afterwards, from a person Tickzy no longer knows.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`inbound:${workspaceId}`}, 0))`);
  const [contact] = await tx.select().from(schema.contacts).where(eq(schema.contacts.id, contactId)).for("update");
  if (!contact) throw new AppError("not_found", "Contact not found");
  const identities = await tx.select().from(schema.contactIdentities).where(eq(schema.contactIdentities.contactId, contactId));
  const emails = identities.filter((i) => i.kind === "email").map((i) => i.externalKey.toLowerCase());

  const { messages } = schema;
  const byThem = and(eq(messages.authorType, "contact"), eq(messages.authorId, contactId))!;
  // Issues they opened, or whose requester the team says they are.
  const asked = await tx.select({ id: schema.issues.id }).from(schema.issues).where(eq(schema.issues.requesterContactId, contactId));
  const wroteIn = await tx.selectDistinct({ id: messages.conversationId }).from(messages).where(byThem);
  const about = asked.length ? await tx.selectDistinct({ id: messages.conversationId }).from(messages).where(inArray(messages.issueId, asked.map((i) => i.id))) : [];
  const conversations = [...new Set([...wroteIn, ...about].map((c) => c.id))];
  const shared = conversations.length
    ? new Set((await tx.selectDistinct({ id: messages.conversationId }).from(messages)
      .where(and(inArray(messages.conversationId, conversations), eq(messages.authorType, "contact"), ne(messages.authorId, contactId)))).map((c) => c.id))
    : new Set<string>();
  const own = conversations.filter((c) => !shared.has(c));

  // 1. Messages. The scope is fixed first: the steps below need it after the texts are gone.
  const scope = (await tx.select({ id: messages.id, issueId: messages.issueId }).from(messages)
    .where(own.length ? sql`(${byThem} OR ${inArray(messages.conversationId, own)})` : byThem));
  const ids = scope.map((m) => m.id);
  let files = 0;
  if (ids.length) {
    const inScope = sql`${messages.id} = ANY (${list(ids)})`;
    await tx.update(messages).set({
      bodyText: "", bodyAst: null, deletedAt: sql`coalesce(${messages.deletedAt}, now())`,
      // Kept from the metadata: what the clocks and the turn of the issue were computed from (ADR-057).
      meta: sql`jsonb_build_object('erased', ${ERASED_PERSON}::text) || coalesce((SELECT jsonb_object_agg(key, value) FROM jsonb_each(${messages.meta}) WHERE key IN ('automated', 'spam_complaint', 'retried_at')), '{}'::jsonb)`,
      // An email's Message-ID names the sender's domain. Slack's `channel:time` stays: later edits and deletions find the message by it.
      externalId: sql`CASE WHEN ${messages.source} = 'slack' THEN ${messages.externalId} END`,
      // A reply that has not left yet must not.
      deliveryState: sql`CASE WHEN ${messages.deliveryState} = 'pending' THEN 'failed' ELSE ${messages.deliveryState} END`,
    }).where(inScope);
    const gone = await tx.delete(schema.attachments).where(sql`${schema.attachments.messageId} = ANY (${list(ids)})`).returning({ key: schema.attachments.objectKey });
    files = gone.length;
    const keys = gone.map((a) => a.key).filter((k): k is string => !!k);
    if (keys.length) await tx.insert(schema.outbox).values({ workspaceId, type: "attachment.purge_requested", payload: { keys } });
    await forgetAiAnswers(tx, sql`SELECT unnest(${list(ids)})`);
  }
  if (own.length) {
    await tx.update(schema.conversations).set({ externalThreadKey: null }).where(and(inArray(schema.conversations.id, own), ne(schema.conversations.channelKind, "slack")));
  }
  // Replies to them that stay in shared conversations name their address when it was blocked (ADR-058).
  if (emails.length) {
    await tx.update(messages).set({ meta: sql`${messages.meta} - ARRAY['blocked_recipient', 'delivery_error']` })
      .where(sql`${messages.meta} ->> 'blocked_recipient' = ANY (${list(emails)})`);
  }

  // 2. Titles: of the issues they opened or are the requester of, and of any issue left without a readable message.
  const holders = [...new Set(scope.map((m) => m.issueId).filter((i): i is string => !!i))];
  const left = alias(messages, "left");
  const readable = holders.length
    ? new Set((await tx.select({ id: schema.issues.id }).from(schema.issues).where(and(inArray(schema.issues.id, holders),
      exists(tx.select({ one: sql`1` }).from(left).where(and(eq(left.issueId, schema.issues.id), sql`${left.deletedAt} IS NULL`)))))).map((i) => i.id))
    : new Set<string>();
  const firstBy = holders.length
    ? (await tx.execute(sql`SELECT DISTINCT ON (issue_id) issue_id, author_id FROM messages WHERE issue_id = ANY (${list(holders)}) AND author_type = 'contact' ORDER BY issue_id, created_at, id`))
      .rows.filter((r) => r.author_id === contactId).map((r) => String(r.issue_id))
    : [];
  const titled = [...new Set([...asked.map((i) => i.id), ...firstBy, ...holders.filter((h) => !readable.has(h))])];
  // An issue merged into one of these took its messages along but kept its own title (ADR-055).
  const touched = titled.length
    ? (await tx.execute(sql`WITH RECURSIVE t AS (SELECT id FROM issues WHERE id = ANY (${list(titled)})
        UNION SELECT i.id FROM issues i JOIN t ON i.merged_into_issue_id = t.id WHERE i.requester_contact_id = ${contactId} OR i.requester_contact_id IS NULL) SELECT id FROM t`)).rows.map((r) => String(r.id))
    : [];
  if (touched.length) {
    await tx.update(schema.issues).set({ title: ERASED_PERSON_TITLE, updatedAt: new Date() }).where(inArray(schema.issues.id, touched));
    await tx.execute(sql`SELECT erase_issue_title_history(${list(touched)})`);
  }

  // 3. Raw provider events that mention them, chat sessions, identities, and the person.
  const needles = [...emails, ...identities.filter((i) => i.kind === "slack").map((i) => `"${i.externalKey.split(":").pop()!}"`)];
  const events = needles.length ? Number((await tx.execute(sql`SELECT erase_inbound_events_mentioning(${list(needles)}) AS n`)).rows[0]?.n ?? 0) : 0;
  await tx.delete(schema.widgetVisitors).where(and(isNotNull(schema.widgetVisitors.contactId), eq(schema.widgetVisitors.contactId, contactId)));
  await tx.delete(schema.contactIdentities).where(eq(schema.contactIdentities.contactId, contactId));
  await tx.update(schema.contacts).set({ name: "", roleInAccount: null, custom: {}, accountId: null, accountSource: "manual", updatedAt: new Date(), deletedAt: sql`coalesce(${schema.contacts.deletedAt}, now())` })
    .where(eq(schema.contacts.id, contactId));
  await tx.execute(sql`SELECT log_contact_erasure(${contactId})`);

  const result: ContactErasure = { messages: ids.length, files, issues: touched.length, identities: identities.length, events };
  await tx.insert(schema.auditLog).values({ id: newId("auditLog"), workspaceId, actorType: actor.type, actorId: actor.id, action: "contact.erased", targetType: "contact", targetId: contactId, metadata: { ...result } });
  for (const issueId of new Set([...holders, ...touched])) {
    await tx.insert(schema.outbox).values({ workspaceId, type: "issue.updated", payload: { issue_id: issueId, fields: ["title"] } });
  }
  return result;
}
