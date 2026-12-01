import { and, asc, desc, eq, isNotNull } from "drizzle-orm";
import { schema, withWorkspace, type Db } from "@tickzy/db";
import { PermanentDeliveryError, type ChannelAdapter, type DeliveryResult, type OutboundMessage } from "../messages/delivery.ts";
import { oneLine, type PostmarkClient } from "../../lib/postmark.ts";
import { randomBase32 } from "../../lib/tokens.ts";
import { verifiedSender } from "./sending-domain.ts";

/**
 * Email replies (T-303a, ADR-034): an agent's public reply on an email conversation is sent through Postmark.
 * - To: the customer who last wrote on the thread (their email identity).
 * - Threading: our own Message-ID `<msg_…@sending domain>` (stable across retries), In-Reply-To = the latest inbound
 *   message, References = the thread's message ids (last 20), Subject "Re: <original subject>".
 * - Reply-To: `<forwarding address local part>+<reply token>@<inbound domain>` so the customer's answer comes back
 *   through inbound email and is threaded by the unguessable token (ADR-033).
 * - From: "<agent> at <workspace>" on the workspace's own sending domain once Postmark has verified its DKIM record
 *   (T-303b-1, ADR-037), otherwise on the operator's verified sender. An unverified domain is never used.
 */
export interface EmailAdapterOptions { db: Db; client: PostmarkClient; fromAddress: string; inboundDomain: string }

const display = (s: string) => oneLine(s).replace(/["\\<>]/g, "").slice(0, 120);

export function emailDeliveryAdapter(opts: EmailAdapterOptions): ChannelAdapter {
  const operatorDomain = opts.fromAddress.slice(opts.fromAddress.lastIndexOf("@") + 1);
  return {
    kind: "email",
    async deliver(msg: OutboundMessage): Promise<DeliveryResult> {
      const prepared = await withWorkspace(opts.db, { workspaceId: msg.workspaceId }, async (tx) => {
        const [conversation] = await tx.select().from(schema.conversations).where(eq(schema.conversations.id, msg.conversationId));
        if (!conversation) throw new PermanentDeliveryError("The conversation no longer exists.");
        const [lastInbound] = await tx.select().from(schema.messages)
          .where(and(eq(schema.messages.conversationId, conversation.id), eq(schema.messages.direction, "in")))
          .orderBy(desc(schema.messages.createdAt)).limit(1);
        if (!lastInbound || lastInbound.authorType !== "contact" || !lastInbound.authorId) throw new PermanentDeliveryError("There is no customer email address on this conversation.");
        const [identity] = await tx.select({ key: schema.contactIdentities.externalKey }).from(schema.contactIdentities)
          .where(and(eq(schema.contactIdentities.contactId, lastInbound.authorId), eq(schema.contactIdentities.kind, "email")));
        if (!identity) throw new PermanentDeliveryError("The customer has no email address.");
        const thread = await tx.select({ id: schema.messages.externalId, meta: schema.messages.meta }).from(schema.messages)
          .where(and(eq(schema.messages.conversationId, conversation.id), isNotNull(schema.messages.externalId)))
          .orderBy(asc(schema.messages.createdAt));
        const subject = (thread.map((m) => (m.meta as { subject?: string }).subject).find((s) => s) ?? "").trim();
        const [message] = await tx.select().from(schema.messages).where(eq(schema.messages.id, msg.messageId));
        const [author] = message?.authorType === "member" && message.authorId
          ? await tx.select({ name: schema.users.name, email: schema.users.email }).from(schema.users).where(eq(schema.users.id, message.authorId))
          : [];
        const [ws] = await tx.select({ name: schema.workspaces.name }).from(schema.workspaces).where(eq(schema.workspaces.id, msg.workspaceId));
        const [endpoint] = conversation.endpointId ? await tx.select().from(schema.channelEndpoints).where(eq(schema.channelEndpoints.id, conversation.endpointId)) : [];
        // Threads created before reply tokens existed get one now (persisted, so later replies reuse it).
        let token = conversation.replyToken;
        if (!token) {
          token = randomBase32(20);
          await tx.update(schema.conversations).set({ replyToken: token }).where(eq(schema.conversations.id, conversation.id));
        }
        const sender = await verifiedSender(tx);
        return { sender, to: identity.key, refs: thread.map((m) => m.id!).filter((id) => /^<[^<>\s]{1,300}>$/.test(id)), inReplyTo: lastInbound.externalId, subject, author, workspace: ws?.name ?? "Support", endpoint, token };
      });

      const local = prepared.endpoint?.externalId.split("@")[0];
      if (!local) throw new PermanentDeliveryError("This conversation has no forwarding address to receive the customer's answer.");
      const fromAddress = prepared.sender?.address ?? opts.fromAddress;
      const messageIdHeader = `<${msg.messageId}@${prepared.sender?.domain ?? operatorDomain}>`;
      const who = prepared.author?.name || prepared.author?.email?.split("@")[0] || "Support";
      const subject = prepared.subject ? `Re: ${prepared.subject}` : `Re: your message to ${prepared.workspace}`;
      const headers = [{ Name: "Message-ID", Value: messageIdHeader }];
      if (prepared.inReplyTo && /^<[^<>\s]{1,300}>$/.test(prepared.inReplyTo)) headers.push({ Name: "In-Reply-To", Value: prepared.inReplyTo });
      if (prepared.refs.length) headers.push({ Name: "References", Value: prepared.refs.slice(-20).join(" ") });
      const sent = await opts.client.send({
        From: `"${display(who)} at ${display(prepared.workspace)}" <${fromAddress}>`,
        To: prepared.to,
        ReplyTo: `${local}+${prepared.token}@${opts.inboundDomain}`,
        Subject: subject,
        TextBody: msg.bodyText,
        Headers: headers,
        Tag: "reply",
        Metadata: { workspace_id: msg.workspaceId, message_id: msg.messageId },
      });
      return { externalId: messageIdHeader, providerMessageId: sent.messageId };
    },
  };
}
