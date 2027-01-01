import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { AppError, newId } from "@tickzy/shared";
import { schema, withWorkspace, type Db } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";
import { issueKey } from "../issues/domain.ts";

const MAX_MESSAGES = 20_000;

/**
 * What the workspace holds about one person, as a file to give to them (T-608, ADR-064; GDPR art. 15 and 20): who they
 * are, their issues, what they wrote and what the team answered. Internal notes are counted, not included: whether the
 * team's own notes belong in the answer is the workspace's decision.
 */
export async function exportContact(db: Db, ctx: MemberContext, contactId: string): Promise<Record<string, unknown>> {
  return withWorkspace(db, ctx, async (tx) => {
    const [contact] = await tx.select().from(schema.contacts).where(eq(schema.contacts.id, contactId));
    if (!contact) throw new AppError("not_found", "Contact not found");
    const [ws] = await tx.select().from(schema.workspaces);
    const identities = await tx.select().from(schema.contactIdentities).where(eq(schema.contactIdentities.contactId, contactId)).orderBy(asc(schema.contactIdentities.createdAt));
    const [account] = contact.accountId ? await tx.select({ name: schema.accounts.name }).from(schema.accounts).where(eq(schema.accounts.id, contact.accountId)) : [];
    const visitors = await tx.select().from(schema.widgetVisitors).where(eq(schema.widgetVisitors.contactId, contactId));
    const { messages } = schema;
    const theirs = and(eq(messages.authorType, "contact"), eq(messages.authorId, contactId));
    const wroteIn = (await tx.selectDistinct({ id: messages.conversationId }).from(messages).where(theirs)).map((c) => c.id);
    const shared = wroteIn.length ? (await tx.selectDistinct({ id: messages.conversationId }).from(messages)
      .where(and(inArray(messages.conversationId, wroteIn), eq(messages.authorType, "contact"), ne(messages.authorId, contactId)))).map((c) => c.id) : [];
    const all = wroteIn.length ? await tx.select().from(messages).where(inArray(messages.conversationId, wroteIn)).orderBy(asc(messages.createdAt), asc(messages.id)).limit(MAX_MESSAGES + 1) : [];
    if (all.length > MAX_MESSAGES) throw new AppError("conflict", "This person has too many messages for one file. Export the whole workspace instead.");
    // In a conversation with several customers, the others' words are not this person's data.
    const shown = all.filter((m) => m.deletedAt === null && m.visibility === "public" && (m.authorId === contactId || (m.direction === "out") || !shared.includes(m.conversationId)));
    const files = shown.length ? await tx.select().from(schema.attachments).where(inArray(schema.attachments.messageId, shown.map((m) => m.id))).orderBy(asc(schema.attachments.position)) : [];
    const issueIds = [...new Set(all.map((m) => m.issueId).filter((i): i is string => !!i))];
    const asked = await tx.select().from(schema.issues).where(eq(schema.issues.requesterContactId, contactId));
    const others = issueIds.filter((i) => !asked.some((a) => a.id === i));
    const issues = [...asked, ...(others.length ? await tx.select().from(schema.issues).where(inArray(schema.issues.id, others)) : [])].sort((a, b) => a.number - b.number);
    const keyOf = new Map(issues.map((i) => [i.id, issueKey(ws!.issuePrefix, i.number)]));
    await tx.insert(schema.auditLog).values({ id: newId("auditLog"), workspaceId: ctx.workspaceId, actorType: ctx.actor.type, actorId: ctx.actor.id, action: "contact.exported", targetType: "contact", targetId: contactId, metadata: { messages: shown.length } });
    return {
      format: "tickzy-contact-export/1",
      exported_at: new Date().toISOString(),
      workspace: ws!.name,
      contact: { id: contact.id, name: contact.name, account: account?.name ?? null, role_in_account: contact.roleInAccount, custom: contact.custom, created_at: contact.createdAt.toISOString() },
      identities: identities.map((i) => ({ kind: i.kind, value: i.externalKey, added_at: i.createdAt.toISOString() })),
      chat_sessions: visitors.map((v) => ({ external_user_id: v.externalUserId, email: v.verifiedEmail, name: v.displayName, started_at: v.createdAt.toISOString(), last_seen_at: v.lastSeenAt.toISOString() })),
      issues: issues.map((i) => ({ key: keyOf.get(i.id), title: i.title, status: i.statusCategory, channel: i.channelKind, custom: i.custom, created_at: i.createdAt.toISOString(), closed_at: i.closedAt?.toISOString() ?? null })),
      messages: shown.map((m) => ({
        issue: m.issueId ? keyOf.get(m.issueId) ?? null : null, written_by: m.authorId === contactId ? "them" : "team", channel: m.source, sent_at: m.createdAt.toISOString(), text: m.bodyText,
        files: files.filter((f) => f.messageId === m.id).map((f) => ({ name: f.filename, type: f.mime, bytes: f.size })),
      })),
      internal_notes_not_included: all.filter((m) => m.visibility === "internal" && m.deletedAt === null).length,
    };
  });
}
