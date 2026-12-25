import { createHash, timingSafeEqual } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { schema, type Tx } from "@tickzy/db";
import { newId } from "@tickzy/shared";
import type { InboundChannel, InboundFile, StoredInboundEvent } from "../ingest/channel.ts";
import { inboundFileKey, inboundFilesPrefix } from "../../lib/storage.ts";
import { recordInboundMessage } from "../messages/inbound.ts";
import { failDelivery } from "../issues/undelivered.ts";
import { formattedEmail } from "./html-ast.ts";
import { inboundRecipient, normalizeEmail, withoutAttachmentContent, type PostmarkInbound } from "./parse.ts";

/**
 * Email over Postmark inbound webhooks (T-302a, ADR-033, threat model §6.3).
 * - Authenticity: Postmark does not sign inbound webhooks; it recommends HTTP Basic credentials in the webhook URL
 *   (+ allow-listing its IP ranges at the edge). Both parts are compared in constant time.
 * - Routing: the address on our inbound domain (OriginalRecipient first, so mail forwarded from a customer's own
 *   support@ address works); plus-addressing carries the per-thread reply token.
 * - Threading: reply token → In-Reply-To/References (only for verified senders) → new thread. Automated mail that
 *   matches no thread is dropped (loop guard); on a thread it is stored but never reopens or changes status.
 */
/** Postmark outbound webhook payloads (bounce, delivery, spam complaint) — the fields we use. */
interface DeliveryEventPayload {
  RecordType?: string; MessageID?: string; Type?: string; TypeCode?: number; Description?: string; Details?: string;
  Email?: string; Recipient?: string; BouncedAt?: string; DeliveredAt?: string; Inactive?: boolean;
}
const DELIVERY_RECORDS = new Set(["Bounce", "Delivery", "SpamComplaint"]);
/** Postmark reports these as bounces, but they are answers to an email that arrived (Bounce API types, 2026-12-25). */
const AUTOMATIC_ANSWERS = new Set(["AutoResponder", "Subscribe", "Unsubscribe", "AddressChange"]);

/**
 * A bounce or complaint marks our message failed with a readable reason (and tells the inbox through the outbox);
 * a delivery records when the receiving server accepted it. Unknown messages are ignored.
 */
async function applyDeliveryEvent(tx: Tx, ev: StoredInboundEvent): Promise<"processed" | "ignored"> {
  const p = ev.payload as DeliveryEventPayload;
  const [m] = await tx.select().from(schema.messages).where(and(eq(schema.messages.providerMessageId, p.MessageID!), eq(schema.messages.direction, "out")));
  if (!m) return "ignored";
  if (p.RecordType === "Delivery") {
    await tx.update(schema.messages).set({ meta: sql`${schema.messages.meta} || ${JSON.stringify({ delivered_at: p.DeliveredAt ?? new Date().toISOString() })}::jsonb` }).where(eq(schema.messages.id, m.id));
    return "processed";
  }
  if (p.RecordType === "Bounce" && AUTOMATIC_ANSWERS.has(p.Type ?? "")) return "ignored";
  const reason = p.RecordType === "SpamComplaint"
    ? "The recipient marked this email as spam; their address no longer receives email from this workspace."
    : `The email bounced${p.Type ? ` (${p.Type})` : ""}${p.Description ? `: ${p.Description}` : "."}`;
  await failDelivery(tx, ev.workspaceId, m.id, {
    reason, from: ["pending", "sent"], event: { reason: p.RecordType },
    meta: p.RecordType === "SpamComplaint" ? { spam_complaint: true } : { bounce: { type: p.Type ?? null, inactive: p.Inactive ?? null }, ...(p.Inactive && p.Email ? { blocked_recipient: p.Email.trim().toLowerCase().slice(0, 320) } : {}) },
  });
  return "processed";
}

export interface PostmarkInboundOptions {
  username: string; password: string; inboundDomain: string;
  /** Attachment import (ADR-036): whether files are written to object storage, and whether a virus scanner runs. */
  attachments?: { store: boolean; scanner: boolean } | undefined;
}

/** Per-file and per-message limits for import; larger files are recorded as not stored. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_ATTACHMENTS = 50;

/** A display filename: no path, no control characters, bounded. The download always forces this name. */
export function safeFilename(name: string | undefined): string {
  const base = (name ?? "").split(/[/\\]/).pop() ?? "";
  const clean = [...base].filter((ch) => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f).join("").trim().replace(/^\.+/, "");
  return clean.slice(0, 255) || "attachment";
}

// Postmark caps attachments at 35 MB in total; base64 adds a third. Refusing larger bodies would make Postmark
// retry and finally drop the customer's email, so the limit is above what Postmark can send.
const MAX_BODY_BYTES = 50 * 1024 * 1024;
const digest = (s: string) => createHash("sha256").update(s).digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

export function postmarkInboundChannel(opts: PostmarkInboundOptions): InboundChannel {
  return {
    kind: "email",
    maxBodyBytes: MAX_BODY_BYTES,

    verify({ headers }) {
      const header = String(headers.authorization ?? "");
      if (!header.startsWith("Basic ")) return false;
      const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      if (sep < 0) return false;
      // Both comparisons always run (no early exit that would reveal which part was wrong).
      const userOk = same(decoded.slice(0, sep), opts.username);
      const passOk = same(decoded.slice(sep + 1), opts.password);
      return userOk && passOk;
    },

    parse({ raw, headers }) {
      const p = JSON.parse(raw.toString("utf8")) as PostmarkInbound & DeliveryEventPayload;
      // Outbound delivery events (bounce, delivery, spam complaint) share this endpoint and its credentials.
      if (typeof p === "object" && p !== null && typeof p.RecordType === "string") {
        if (!DELIVERY_RECORDS.has(p.RecordType) || typeof p.MessageID !== "string" || !p.MessageID) return { kind: "ignore", reason: `record type ${p.RecordType}` };
        const trace = String(headers["x-pm-webhook-trace-id"] ?? "").slice(0, 200);
        const who = String(p.Email ?? p.Recipient ?? "").slice(0, 320);
        return {
          kind: "event", eventId: trace ? `trace:${trace}` : `${p.RecordType}:${p.MessageID}:${who}`,
          route: { by: "provider_message", providerMessageId: p.MessageID },
          // The complaint/bounce dump can contain the whole original email: never stored.
          payload: { RecordType: p.RecordType, MessageID: p.MessageID, Type: p.Type, TypeCode: p.TypeCode, Description: p.Description?.slice(0, 500),
            Details: p.Details?.slice(0, 500), Email: p.Email, Recipient: p.Recipient, BouncedAt: p.BouncedAt, DeliveredAt: p.DeliveredAt, Inactive: p.Inactive },
        };
      }
      if (typeof p !== "object" || p === null || typeof p.MessageID !== "string" || !p.MessageID) throw new Error("not a Postmark inbound payload");
      const to = inboundRecipient(p, opts.inboundDomain);
      if (!to) return { kind: "ignore", reason: "no recipient on the inbound domain" };
      // Attachment bytes go to object storage (by position), never into the stored payload; the payload records
      // which positions were stored and their real (decoded) size, so processing agrees with what the route wrote.
      const files: InboundFile[] = [];
      const stored = new Map<number, number>();
      if (opts.attachments?.store) {
        (p.Attachments ?? []).slice(0, MAX_ATTACHMENTS).forEach((a, position) => {
          if (typeof a.Content !== "string" || !a.Content) return;
          const data = Buffer.from(a.Content, "base64");
          if (data.length === 0 || data.length > MAX_ATTACHMENT_BYTES) return;
          files.push({ position, data, contentType: "application/octet-stream" });
          stored.set(position, data.length);
        });
      }
      const payload = withoutAttachmentContent(p);
      payload.Attachments = (payload.Attachments ?? []).map((a, position) => ({ ...a, TickzyStoredBytes: stored.get(position) ?? null }));
      return {
        kind: "event", eventId: p.MessageID,
        route: { by: "endpoint", endpointKind: "email_address", externalId: to.address },
        payload, files,
      };
    },

    async process(tx: Tx, ev: StoredInboundEvent) {
      if (typeof (ev.payload as DeliveryEventPayload).RecordType === "string") return applyDeliveryEvent(tx, ev);
      const p = ev.payload as PostmarkInbound;
      const mail = normalizeEmail(p);
      if (!mail.from) return "ignored";
      const token = inboundRecipient(p, opts.inboundDomain)?.token ?? null;

      // 1. Reply token: unguessable, so it proves the reply belongs to the thread even for unverified senders.
      let conversation = token
        ? (await tx.select().from(schema.conversations).where(and(eq(schema.conversations.replyToken, token), eq(schema.conversations.channelKind, "email"))))[0]
        : undefined;
      // 2. Headers: only a verified sender may continue an existing thread this way (anyone can forge headers).
      let threadUnverified = false;
      if (!conversation && mail.replyTo.length) {
        // Any message of an email conversation — the customer's earlier mail or our reply (its Message-ID).
        const [earlier] = await tx.select({ conversationId: schema.messages.conversationId }).from(schema.messages)
          .innerJoin(schema.conversations, eq(schema.conversations.id, schema.messages.conversationId))
          .where(and(eq(schema.conversations.channelKind, "email"), inArray(schema.messages.externalId, mail.replyTo)))
          .orderBy(desc(schema.messages.createdAt)).limit(1);
        if (earlier && mail.verified) {
          conversation = (await tx.select().from(schema.conversations).where(eq(schema.conversations.id, earlier.conversationId)))[0];
        } else if (earlier) {
          threadUnverified = true;
        }
      }
      // 3. Automated mail never starts an issue (loop guard).
      if (!conversation && mail.automated) return "ignored";

      const formatted = formattedEmail(p.HtmlBody, mail.body);
      const [endpoint] = ev.endpointId ? await tx.select().from(schema.channelEndpoints).where(eq(schema.channelEndpoints.id, ev.endpointId)) : [];
      const recorded = await recordInboundMessage(tx, ev.workspaceId, {
        channel: "email",
        threadKey: conversation?.externalThreadKey ?? mail.messageId,
        conversationId: conversation?.id,
        endpointId: ev.endpointId,
        externalId: mail.messageId,
        sender: { kind: "email", key: mail.from.email, name: mail.from.name || undefined },
        body: mail.body || "(empty message)",
        bodyAst: formatted.doc,
        title: mail.subject || undefined,
        endpointDefaultAccountId: endpoint?.defaultAccountId ?? null,
        automated: !!mail.automated,
        trustSenderDomain: mail.verified,
        meta: {
          subject: mail.subject,
          sender_verified: mail.verified,
          ...(mail.spam ? { spam: true } : {}),
          ...(mail.automated ? { automated_reason: mail.automated } : {}),
          ...(threadUnverified ? { thread_unverified: true } : {}),
          ...(formatted.imagesBlocked ? { images_blocked: formatted.imagesBlocked } : {}),
        },
      });
      // The same email delivered again under another Postmark id: nothing new (its files are removed as ignored).
      if (recorded.duplicate) return "ignored";
      await recordAttachments(tx, ev, recorded.messageId, p, opts.attachments);
      return "processed";
    },
  };
}

/**
 * One `attachments` row per file (ADR-036). Stored files start `pending` and are queued for the virus scan
 * (`unscanned` when no scanner runs — development only); the rest are `not_stored` with the reason.
 */
async function recordAttachments(tx: Tx, ev: StoredInboundEvent, messageId: string, p: PostmarkInbound, cfg: PostmarkInboundOptions["attachments"]): Promise<void> {
  const scanner = cfg?.scanner ?? false;
  const list = (p.Attachments ?? []) as (NonNullable<PostmarkInbound["Attachments"]>[number] & { TickzyStoredBytes?: number | null })[];
  if (!list.length) return;
  const prefix = inboundFilesPrefix(ev.workspaceId, "email", ev.providerEventId);
  const rows = list.slice(0, 1000).map((a, position) => {
    const stored = typeof a.TickzyStoredBytes === "number";
    const cid = (a.ContentID ?? "").trim().replace(/^<|>$/g, "").slice(0, 200) || null;
    return {
      id: newId("attachment"), workspaceId: ev.workspaceId, messageId, position,
      filename: safeFilename(a.Name), mime: (a.ContentType ?? "application/octet-stream").slice(0, 100),
      size: stored ? a.TickzyStoredBytes! : Math.max(0, Math.floor(Number(a.ContentLength) || 0)),
      contentId: cid, inline: !!cid,
      objectKey: stored ? inboundFileKey(prefix, position) : null,
      scanState: stored ? (scanner ? "pending" as const : "unscanned" as const) : "not_stored" as const,
      scanDetail: stored ? null : position >= MAX_ATTACHMENTS ? "More than 50 files in one message." : !cfg?.store ? "File storage is not configured." : (a.ContentLength ?? 0) > MAX_ATTACHMENT_BYTES ? "Larger than 25 MB." : "The file was empty or too large (25 MB limit).",
    };
  });
  const inserted = await tx.insert(schema.attachments).values(rows).onConflictDoNothing().returning({ id: schema.attachments.id, scanState: schema.attachments.scanState });
  const pending = inserted.filter((r) => r.scanState === "pending");
  if (pending.length) {
    await tx.insert(schema.outbox).values(pending.map((r) => ({ workspaceId: ev.workspaceId, type: "attachment.received", payload: { attachment_id: r.id, message_id: messageId } })));
  }
}
