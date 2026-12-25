import { and, eq, gt, sql } from "drizzle-orm";
import { AppError, newId } from "@tickzy/shared";
import { schema, withWorkspace, type Db } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";
import type { SuppressionClient } from "../../lib/postmark.ts";

/**
 * Blocked recipients (T-303b-2b, ADR-058). After a hard bounce Postmark sends nothing more to an address. That list
 * belongs to the operator's server and is shared by every workspace, so a workspace never sees it: an admin can only
 * unblock the address of the workspace's own undelivered reply, only after a bounce, and once a week per address.
 */
export const UNBLOCK_EVERY_DAYS = 7;
const ACTION = "email_recipient.unblocked";

export function createRecipientService(db: Db, client: SuppressionClient | null) {
  return {
    unblock: (ctx: MemberContext, messageId: string): Promise<{ message_id: string; unblocked: true }> => withWorkspace(db, ctx, async (tx) => {
      const [m] = await tx.select().from(schema.messages).where(eq(schema.messages.id, messageId)).for("update");
      if (!m) throw new AppError("not_found", "Message not found");
      const address = m.deliveryState === "failed" && typeof m.meta.blocked_recipient === "string" ? m.meta.blocked_recipient : null;
      if (!address) throw new AppError("conflict", "This reply was not refused because of a blocked address.");
      if (!client) throw new AppError("conflict", "Blocked addresses cannot be managed on this server (EMAIL_TRANSPORT=postmark).");
      // Still a customer of this workspace. The contact's lock makes two admins take turns, so the weekly limit holds.
      const [identity] = await tx.select().from(schema.contactIdentities)
        .where(and(eq(schema.contactIdentities.kind, "email"), eq(schema.contactIdentities.externalKey, address)));
      if (!identity) throw new AppError("conflict", "This address no longer belongs to a contact.");
      await tx.select({ id: schema.contacts.id }).from(schema.contacts).where(eq(schema.contacts.id, identity.contactId)).for("update");

      const blocked = await client.suppression(address);
      if (blocked) {
        // One answer for complaints, unsubscribes and the operator's own blocks: which one may come from another workspace's mail.
        const refused = () => new AppError("conflict", "This address cannot be unblocked. Ask the customer for another address or contact them another way.");
        if (blocked.reason !== "HardBounce") throw refused();
        const [recent] = await tx.select({ id: schema.auditLog.id }).from(schema.auditLog)
          .where(and(eq(schema.auditLog.action, ACTION), eq(schema.auditLog.targetId, identity.id), gt(schema.auditLog.createdAt, sql`now() - make_interval(days => ${UNBLOCK_EVERY_DAYS})`))).limit(1);
        if (recent) throw new AppError("conflict", `This address was unblocked in the last ${UNBLOCK_EVERY_DAYS} days and bounced again. Check the address with the customer.`);
        if (!(await client.unsuppress(address))) throw refused();
        await tx.insert(schema.auditLog).values({ id: newId("auditLog"), workspaceId: ctx.workspaceId, actorType: ctx.actor.type, actorId: ctx.actor.id, action: ACTION, targetType: "contact_identity", targetId: identity.id, metadata: { message_id: m.id, contact_id: identity.contactId } });
      }
      await tx.update(schema.messages).set({ meta: sql`(${schema.messages.meta} - 'blocked_recipient') || ${JSON.stringify({ recipient_unblocked_at: new Date().toISOString() })}::jsonb` }).where(eq(schema.messages.id, m.id));
      await tx.insert(schema.outbox).values({ workspaceId: ctx.workspaceId, type: "message.recipient_unblocked", payload: { message_id: m.id, issue_id: m.issueId } });
      return { message_id: m.id, unblocked: true };
    }),
  };
}
