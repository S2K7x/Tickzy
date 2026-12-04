import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { AppError, newId } from "@tickzy/shared";
import { schema, withWorkspace, type Db, type Tx } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";
import { randomBase32 } from "../../lib/tokens.ts";
import { connectionContext, type Vault } from "../../lib/vault.ts";
import { addEmailIdentity, linkIdentityToEmailContact, normalizeIdentityKey } from "../customers/resolution.ts";
import { recordInboundMessage } from "../messages/inbound.ts";
import { authorName } from "../messages/service.ts";
import { markSeen } from "./notify.ts";

/**
 * Chat widget (T-308a, ADR-043; threat model §6.5, TM-11). Admin settings (key, allowed origins, identity secret in
 * the vault) and the visitor API: sessions with hashed tokens, HMAC identity verification (unsigned = anonymous),
 * and the visitor's own conversation — public messages only.
 */
export const MAX_WIDGET_MESSAGE = 5000;

export interface WidgetDto {
  id: string; key: string; name: string; greeting: string; allowed_origins: string[]; status: "active" | "disabled"; created_at: string;
}
interface Settings { greeting?: string; allowed_origins?: string[] }
type Endpoint = typeof schema.channelEndpoints.$inferSelect;

const toDto = (e: Endpoint): WidgetDto => {
  const s = e.settings as Settings;
  return { id: e.id, key: e.externalId, name: e.name, greeting: s.greeting ?? "", allowed_origins: s.allowed_origins ?? [], status: e.status, created_at: e.createdAt.toISOString() };
};

/** An exact web origin (`https://host[:port]`; `http://` only for localhost development). */
export function normalizeOrigin(input: string): string | null {
  try {
    const u = new URL(input.trim());
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if ((u.protocol !== "https:" && !(u.protocol === "http:" && local)) || u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) return null;
    return u.origin;
  } catch {
    return null;
  }
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const signUser = (secret: string, userId: string) => createHmac("sha256", secret).update(userId).digest("hex");

async function audit(tx: Tx, ctx: MemberContext, action: string, id: string, metadata: Record<string, unknown>) {
  await tx.insert(schema.auditLog).values({ id: newId("auditLog"), workspaceId: ctx.workspaceId, actorType: ctx.actor.type, actorId: ctx.actor.id, action, targetType: "channel_endpoint", targetId: id, metadata });
}
const currentWidget = async (tx: Tx) => (await tx.select().from(schema.channelEndpoints).where(eq(schema.channelEndpoints.kind, "widget")).orderBy(asc(schema.channelEndpoints.createdAt)).limit(1))[0] ?? null;

export function createWidgetService(db: Db, vault: Vault | null) {
  const needVault = () => {
    if (!vault) throw new AppError("conflict", "The chat widget needs TOKEN_ENCRYPTION_KEYS on this server (its secret is stored encrypted).");
    return vault;
  };
  const cleanOrigins = (list: string[]) => {
    const out: string[] = [];
    for (const [i, o] of list.entries()) {
      const n = normalizeOrigin(o);
      if (!n) throw new AppError("validation_failed", "Allowed origins look like https://app.example.com (no path)", [{ path: `allowed_origins.${i}`, issue: "invalid origin" }]);
      if (!out.includes(n)) out.push(n);
    }
    return out;
  };
  const secretOf = (conn: typeof schema.channelConnections.$inferSelect) =>
    (JSON.parse(needVault().open(conn.credentialsEnc!, connectionContext(conn.workspaceId, conn.id))) as { widget_secret: string }).widget_secret;

  return {
    configured: () => !!vault,

    get: (ctx: MemberContext) => withWorkspace(db, ctx, async (tx) => {
      const w = await currentWidget(tx);
      return { configured: !!vault, widget: w ? toDto(w) : null };
    }),

    create: (ctx: MemberContext, input: { name?: string | undefined; allowed_origins?: string[] | undefined }) => withWorkspace(db, ctx, async (tx) => {
      const v = needVault();
      if (await currentWidget(tx)) throw new AppError("conflict", "This workspace already has a chat widget.");
      const origins = cleanOrigins(input.allowed_origins ?? []);
      let [conn] = await tx.select().from(schema.channelConnections).where(and(eq(schema.channelConnections.kind, "widget"), eq(schema.channelConnections.status, "active")));
      if (!conn) [conn] = await tx.insert(schema.channelConnections).values({ id: newId("channelConnection"), workspaceId: ctx.workspaceId, kind: "widget" }).returning();
      const secret = randomBytes(32).toString("base64url");
      await tx.update(schema.channelConnections).set({ credentialsEnc: v.seal(JSON.stringify({ widget_secret: secret }), connectionContext(ctx.workspaceId, conn!.id)), updatedAt: new Date() })
        .where(eq(schema.channelConnections.id, conn!.id));
      const [row] = await tx.insert(schema.channelEndpoints).values({
        id: newId("channelEndpoint"), workspaceId: ctx.workspaceId, connectionId: conn!.id, kind: "widget", externalId: `wk_${randomBase32(16)}`,
        name: input.name?.trim() || "Chat", endpointType: "customer", settings: { allowed_origins: origins, greeting: "" },
      }).returning();
      await audit(tx, ctx, "widget.created", row!.id, { allowed_origins: origins });
      return { ...toDto(row!), secret };
    }),

    update: (ctx: MemberContext, input: { name?: string | undefined; greeting?: string | undefined; allowed_origins?: string[] | undefined; status?: "active" | "disabled" | undefined }) => withWorkspace(db, ctx, async (tx) => {
      const w = await currentWidget(tx);
      if (!w) throw new AppError("not_found", "No chat widget");
      const s = { ...(w.settings as Settings) };
      if (input.allowed_origins !== undefined) s.allowed_origins = cleanOrigins(input.allowed_origins);
      if (input.greeting !== undefined) s.greeting = input.greeting.trim().slice(0, 300);
      const [row] = await tx.update(schema.channelEndpoints).set({ settings: s, ...(input.name ? { name: input.name.trim() } : {}), ...(input.status ? { status: input.status } : {}), updatedAt: new Date() })
        .where(eq(schema.channelEndpoints.id, w.id)).returning();
      await audit(tx, ctx, "widget.updated", w.id, { fields: Object.keys(input) });
      return toDto(row!);
    }),

    /** Shows the identity secret again (it lives in the vault, not in plain text). Audited. */
    revealSecret: (ctx: MemberContext) => withWorkspace(db, ctx, async (tx) => {
      const w = await currentWidget(tx);
      if (!w) throw new AppError("not_found", "No chat widget");
      const [conn] = await tx.select().from(schema.channelConnections).where(eq(schema.channelConnections.id, w.connectionId));
      await audit(tx, ctx, "widget.secret_revealed", w.id, {});
      return { secret: secretOf(conn!) };
    }),

    /** New secret: every identity signed with the old one becomes anonymous until the host uses the new one. */
    rotateSecret: (ctx: MemberContext) => withWorkspace(db, ctx, async (tx) => {
      const v = needVault();
      const w = await currentWidget(tx);
      if (!w) throw new AppError("not_found", "No chat widget");
      const secret = randomBytes(32).toString("base64url");
      await tx.update(schema.channelConnections).set({ credentialsEnc: v.seal(JSON.stringify({ widget_secret: secret }), connectionContext(ctx.workspaceId, w.connectionId)), updatedAt: new Date() })
        .where(eq(schema.channelConnections.id, w.connectionId));
      await audit(tx, ctx, "widget.secret_rotated", w.id, {});
      return { secret };
    }),
  };
}

// ---------------------------------------------------------------- visitor API

export interface WidgetTarget { workspaceId: string; connectionId: string; endpointId: string }
export interface VisitorIdentity { user_id: string; user_hash: string; email?: string | undefined; name?: string | undefined }
export interface VisitorMessage { id: string; from: "visitor" | "team"; author: string | null; body: string; created_at: string }

/** The widget a public key points to (registered definer, ADR-022), or null when unknown/disabled. */
export async function resolveWidgetKey(db: Db, key: string): Promise<WidgetTarget | null> {
  if (!/^wk_[a-z2-7]{26}$/.test(key)) return null;
  const res = await db.execute(sql`SELECT workspace_id, connection_id, endpoint_id FROM ingest_route_endpoint('widget', ${key})`);
  const r = res.rows[0] as { workspace_id: string; connection_id: string; endpoint_id: string } | undefined;
  return r ? { workspaceId: r.workspace_id, connectionId: r.connection_id, endpointId: r.endpoint_id } : null;
}

const threadKeyOf = (v: typeof schema.widgetVisitors.$inferSelect) => (v.externalUserId ? `user:${v.externalUserId}` : `visitor:${v.id}`);
const identityKeyOf = (v: typeof schema.widgetVisitors.$inferSelect) =>
  normalizeIdentityKey("widget", v.externalUserId ? `${v.endpointId}:${v.externalUserId}` : `${v.endpointId}:visitor:${v.id}`);

export function createVisitorService(db: Db, vault: Vault | null) {
  async function visitorByToken(tx: Tx, target: WidgetTarget, token: string | null) {
    if (!token || token.length < 20 || token.length > 100) return null;
    const [v] = await tx.select().from(schema.widgetVisitors).where(and(eq(schema.widgetVisitors.endpointId, target.endpointId), eq(schema.widgetVisitors.tokenHash, sha256(token))));
    return v ?? null;
  }
  async function newVisitor(tx: Tx, target: WidgetTarget, externalUserId: string | null) {
    const token = randomBytes(32).toString("base64url");
    const [v] = await tx.insert(schema.widgetVisitors).values({ id: newId("widgetVisitor"), workspaceId: target.workspaceId, endpointId: target.endpointId, tokenHash: sha256(token), externalUserId }).returning();
    return { visitor: v!, token };
  }
  async function conversationOf(tx: Tx, target: WidgetTarget, v: typeof schema.widgetVisitors.$inferSelect) {
    const [conv] = await tx.select({ id: schema.conversations.id }).from(schema.conversations).where(and(eq(schema.conversations.channelKind, "widget"),
      eq(schema.conversations.endpointId, target.endpointId), eq(schema.conversations.externalThreadKey, threadKeyOf(v))));
    return conv ?? null;
  }
  async function messagesOf(tx: Tx, target: WidgetTarget, v: typeof schema.widgetVisitors.$inferSelect, after?: string): Promise<VisitorMessage[]> {
    const conv = await conversationOf(tx, target, v);
    if (!conv) return [];
    const [cursor] = after ? await tx.select({ createdAt: schema.messages.createdAt }).from(schema.messages).where(and(eq(schema.messages.id, after), eq(schema.messages.conversationId, conv.id))) : [];
    // Public messages only: internal notes are never shown to the visitor (FR-3.5).
    const rows = await tx.select().from(schema.messages).where(and(eq(schema.messages.conversationId, conv.id), eq(schema.messages.visibility, "public"),
      isNull(schema.messages.deletedAt), ...(cursor ? [gt(schema.messages.createdAt, cursor.createdAt)] : []))).orderBy(asc(schema.messages.createdAt)).limit(200);
    const out: VisitorMessage[] = [];
    for (const m of rows) {
      out.push({ id: m.id, from: m.direction === "in" ? "visitor" : "team", author: m.direction === "out" ? await authorName(tx, m) : null, body: m.bodyText, created_at: m.createdAt.toISOString() });
    }
    return out;
  }

  return {
    /**
     * Start or resume a session. A valid signed identity binds the visitor to that user (a different user on the same
     * browser gets a fresh visitor — never another user's history); anything unsigned or invalid stays anonymous.
     */
    async session(target: WidgetTarget, token: string | null, identity: VisitorIdentity | undefined) {
      return withWorkspace(db, { workspaceId: target.workspaceId }, async (tx) => {
        let verifiedUser: string | null = null;
        let identityError: string | null = null;
        if (identity) {
          const [conn] = await tx.select().from(schema.channelConnections).where(eq(schema.channelConnections.id, target.connectionId));
          const secret = vault && conn?.credentialsEnc ? (JSON.parse(vault.open(conn.credentialsEnc, connectionContext(target.workspaceId, conn.id))) as { widget_secret: string }).widget_secret : null;
          const expected = secret ? Buffer.from(signUser(secret, identity.user_id)) : null;
          const given = Buffer.from(identity.user_hash.toLowerCase());
          if (expected && given.length === expected.length && timingSafeEqual(given, expected)) verifiedUser = identity.user_id;
          else identityError = "invalid_signature";
        }
        let v = await visitorByToken(tx, target, token);
        let issued: string | null = null;
        if (!v || (verifiedUser && v.externalUserId !== verifiedUser) || (!verifiedUser && v.externalUserId)) {
          // New browser, another user signed in, or a verified session without a (valid) identity now: start fresh.
          ({ visitor: v, token: issued } = await newVisitor(tx, target, verifiedUser));
        }
        if (verifiedUser) {
          const key = identityKeyOf(v!);
          const email = identity?.email?.trim().toLowerCase();
          const verifiedEmail = email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 320 ? email : null;
          if (verifiedEmail) await linkIdentityToEmailContact(tx, target.workspaceId, "widget", key, verifiedEmail);
          // What the host vouches for (signed session) names the contact on the first message and joins it by email.
          const displayName = identity?.name?.trim().slice(0, 100) || null;
          await tx.update(schema.widgetVisitors).set({ verifiedEmail, displayName }).where(eq(schema.widgetVisitors.id, v!.id));
          v = { ...v!, verifiedEmail, displayName };
        }
        await tx.update(schema.widgetVisitors).set({ lastSeenAt: new Date() }).where(eq(schema.widgetVisitors.id, v!.id));
        const [endpoint] = await tx.select().from(schema.channelEndpoints).where(eq(schema.channelEndpoints.id, target.endpointId));
        return {
          ...(issued ? { visitor_token: issued } : {}), verified: !!verifiedUser, ...(identityError ? { identity_error: identityError } : {}),
          widget: { name: endpoint?.name ?? "Chat", greeting: (endpoint?.settings as Settings | undefined)?.greeting ?? "" },
          messages: await messagesOf(tx, target, v!),
        };
      });
    },

    /** `seen`: the frame polls with it while the chat is open and visible — no email fallback for what was seen (T-308c). */
    async list(target: WidgetTarget, token: string | null, after?: string, seen = false) {
      return withWorkspace(db, { workspaceId: target.workspaceId }, async (tx) => {
        const v = await visitorByToken(tx, target, token);
        if (!v) throw new AppError("unauthenticated", "Unknown visitor");
        await tx.update(schema.widgetVisitors).set({ lastSeenAt: new Date() }).where(eq(schema.widgetVisitors.id, v.id));
        if (seen) {
          const conv = await conversationOf(tx, target, v);
          if (conv) await markSeen(tx, target.workspaceId, conv.id);
        }
        return { messages: await messagesOf(tx, target, v, after) };
      });
    },

    async send(target: WidgetTarget, token: string | null, input: { body: string; client_message_id: string; name?: string | undefined; email?: string | undefined }) {
      return withWorkspace(db, { workspaceId: target.workspaceId }, async (tx) => {
        const v = await visitorByToken(tx, target, token);
        if (!v) throw new AppError("unauthenticated", "Unknown visitor");
        const body = input.body.trim();
        if (!body) throw new AppError("validation_failed", "Write a message", [{ path: "body", issue: "empty" }]);
        const key = identityKeyOf(v);
        const [endpoint] = await tx.select().from(schema.channelEndpoints).where(eq(schema.channelEndpoints.id, target.endpointId));
        const typedEmail = input.email?.trim().toLowerCase();
        const result = await recordInboundMessage(tx, target.workspaceId, {
          channel: "widget", threadKey: threadKeyOf(v), endpointId: target.endpointId, externalId: `${v.id}:${input.client_message_id}`,
          sender: { kind: "widget", key, name: (v.externalUserId ? v.displayName : input.name?.trim().slice(0, 100)) || (v.externalUserId ? undefined : "Website visitor") },
          body, endpointDefaultAccountId: endpoint?.defaultAccountId ?? null, trustSenderDomain: false,
          // An address an anonymous visitor typed is shown, never trusted (TM-11).
          meta: { ...(v.externalUserId ? { identity_verified: true } : { identity_verified: false, ...(typedEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typedEmail) ? { unverified_email: typedEmail.slice(0, 320) } : {}) }) },
        });
        if (!v.contactId) {
          const [ident] = await tx.select({ contactId: schema.contactIdentities.contactId }).from(schema.contactIdentities)
            .where(and(eq(schema.contactIdentities.kind, "widget"), eq(schema.contactIdentities.externalKey, key)));
          if (ident) await tx.update(schema.widgetVisitors).set({ contactId: ident.contactId }).where(eq(schema.widgetVisitors.id, v.id));
        }
        if (v.externalUserId && v.verifiedEmail) await addEmailIdentity(tx, target.workspaceId, "widget", key, v.verifiedEmail);
        const conv = await conversationOf(tx, target, v);
        if (conv) await markSeen(tx, target.workspaceId, conv.id); // writing in the chat means it is open
        const [m] = await tx.select().from(schema.messages).where(inArray(schema.messages.id, [result.messageId]));
        return { id: m!.id, from: "visitor" as const, author: null, body: m!.bodyText, created_at: m!.createdAt.toISOString(), duplicate: result.duplicate };
      });
    },
  };
}
