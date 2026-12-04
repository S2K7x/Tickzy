import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { AppError } from "@tickzy/shared";
import type { Db } from "@tickzy/db";
import { requireMember, WorkspaceHeader } from "../../http/auth.ts";
import { apply as applyRateLimit, type RateLimitStore } from "../../http/rate-limit.ts";
import type { Vault } from "../../lib/vault.ts";
import { createVisitorService, createWidgetService, MAX_WIDGET_MESSAGE, resolveWidgetKey } from "./service.ts";

const Widget = z.object({
  id: z.string(), key: z.string(), name: z.string(), greeting: z.string(), allowed_origins: z.array(z.string()), status: z.enum(["active", "disabled"]), created_at: z.string(),
});
const VisitorMessage = z.object({ id: z.string(), from: z.enum(["visitor", "team"]), author: z.string().nullable(), body: z.string(), created_at: z.string() });
const Identity = z.object({ user_id: z.string().trim().min(1).max(200), user_hash: z.string().max(128), email: z.string().max(320).optional(), name: z.string().max(100).optional() }).strict();
const WidgetHeaders = z.object({ "tickzy-widget-key": z.string().max(64), authorization: z.string().max(200).optional() }).passthrough();

/** Sessions + sends per widget key per minute: an abuse ceiling well above a busy site's page loads (ADR-043). */
const PER_KEY_PER_MIN = 3000;

/** Chat widget (T-308a, ADR-043): admin settings under /v1, the public visitor API under /widget/v1. */
export function widgetRoutes(db: Db, vault: Vault | null, opts: { store: RateLimitStore; install?: { loader_url: string; integrity: string } | null; now?: () => number; perKeyPerMin?: number; pollsPerVisitorPerMin?: number; sendsPerVisitorPerMin?: number; newVisitorsPerIpPerMin?: number }) {
  const admin = createWidgetService(db, vault);
  const visitors = createVisitorService(db, vault);
  const now = opts.now ?? Date.now;
  const tokenOf = (req: FastifyRequest) => {
    const h = String(req.headers.authorization ?? "");
    return h.startsWith("Visitor ") ? h.slice(8).trim() : null;
  };
  async function target(req: FastifyRequest) {
    const key = String(req.headers["tickzy-widget-key"] ?? "");
    const t = await resolveWidgetKey(db, key);
    if (!t) throw new AppError("not_found", "Unknown or disabled widget");
    return t;
  }
  const limit = (reply: Parameters<typeof applyRateLimit>[0], key: string, max: number, message: string) => {
    const t = now();
    const hit = opts.store.hit(key, 60_000, t);
    applyRateLimit(reply, max, hit.count, hit.resetAt, t, message);
  };

  return async function routes(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>();
    // ---- admin (channels:manage, audited)
    r.get("/v1/channels/widget", {
      schema: { tags: ["channels"], summary: "The workspace's chat widget (no secret)", headers: WorkspaceHeader, response: { 200: z.object({ configured: z.boolean(), widget: Widget.nullable(),
        install: z.object({ loader_url: z.string(), integrity: z.string() }).nullable() }) } },
    }, async (req) => ({ ...(await admin.get(await requireMember(db, req, "channels:manage"))), install: opts.install ?? null }));
    r.post("/v1/channels/widget", {
      schema: { tags: ["channels"], summary: "Create the chat widget (returns its identity secret once; it can be revealed again)", headers: WorkspaceHeader,
        body: z.object({ name: z.string().trim().max(80).optional(), allowed_origins: z.array(z.string().max(200)).max(20).optional() }).strict(),
        response: { 201: Widget.extend({ secret: z.string() }) } },
    }, async (req, reply) => reply.code(201).send(await admin.create(await requireMember(db, req, "channels:manage"), req.body)));
    r.patch("/v1/channels/widget", {
      schema: { tags: ["channels"], summary: "Rename, greeting, allowed origins, disable/enable", headers: WorkspaceHeader,
        body: z.object({ name: z.string().trim().min(1).max(80).optional(), greeting: z.string().max(300).optional(), allowed_origins: z.array(z.string().max(200)).max(20).optional(), status: z.enum(["active", "disabled"]).optional() })
          .strict().refine((b) => Object.keys(b).length > 0, "empty patch"),
        response: { 200: Widget } },
    }, async (req) => admin.update(await requireMember(db, req, "channels:manage"), req.body));
    r.post("/v1/channels/widget/secret/reveal", {
      schema: { tags: ["channels"], summary: "Show the identity-verification secret (audited)", headers: WorkspaceHeader, response: { 200: z.object({ secret: z.string() }) } },
    }, async (req) => admin.revealSecret(await requireMember(db, req, "channels:manage")));
    r.post("/v1/channels/widget/secret/rotate", {
      schema: { tags: ["channels"], summary: "Replace the identity-verification secret (audited)", headers: WorkspaceHeader, response: { 200: z.object({ secret: z.string() }) } },
    }, async (req) => admin.rotateSecret(await requireMember(db, req, "channels:manage")));

    // ---- visitor API (public: widget key + visitor token; no cookies)
    r.post("/widget/v1/session", {
      schema: { tags: ["widget"], summary: "Start or resume a visitor session; optionally identify a signed-in user (HMAC)", security: [], headers: WidgetHeaders,
        body: z.object({ identity: Identity.optional() }).strict(),
        response: { 200: z.object({ visitor_token: z.string().optional(), verified: z.boolean(), identity_error: z.string().optional(),
          widget: z.object({ name: z.string(), greeting: z.string() }), messages: z.array(VisitorMessage) }) } },
    }, async (req, reply) => {
      const t = await target(req);
      limit(reply, `widget-key:${t.endpointId}`, opts.perKeyPerMin ?? PER_KEY_PER_MIN, "Too many requests for this widget");
      // Each tokenless session may create a visitor row: a tighter per-IP cap on top of the global per-IP limit.
      if (!tokenOf(req)) limit(reply, `widget-new:${req.ip}`, opts.newVisitorsPerIpPerMin ?? 30, "Too many new chat sessions from this network");
      return visitors.session(t, tokenOf(req), req.body.identity);
    });
    r.get("/widget/v1/messages", {
      schema: { tags: ["widget"], summary: "The visitor's conversation (public messages only), optionally after a message id", security: [], headers: WidgetHeaders,
        querystring: z.object({ after: z.string().max(64).optional(), seen: z.enum(["1"]).optional() }), response: { 200: z.object({ messages: z.array(VisitorMessage) }) } },
    }, async (req, reply) => {
      const t = await target(req);
      // Polling is limited per visitor (the frame polls every few seconds while open), not per widget: a busy site's
      // visitors must not exhaust each other's budget. The global per-IP limit still applies.
      const token = tokenOf(req);
      if (token) limit(reply, `widget-poll:${token.slice(0, 16)}`, opts.pollsPerVisitorPerMin ?? 60, "Too many requests for this chat");
      return visitors.list(t, token, req.query.after, req.query.seen === "1");
    });
    r.post("/widget/v1/messages", {
      schema: { tags: ["widget"], summary: "Send a message as the visitor (idempotent per client_message_id)", security: [], headers: WidgetHeaders,
        body: z.object({ body: z.string().max(MAX_WIDGET_MESSAGE), client_message_id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
          name: z.string().max(100).optional(), email: z.string().max(320).optional() }).strict(),
        response: { 201: VisitorMessage.extend({ duplicate: z.boolean() }) } },
    }, async (req, reply) => {
      const t = await target(req);
      limit(reply, `widget-key:${t.endpointId}`, opts.perKeyPerMin ?? PER_KEY_PER_MIN, "Too many requests for this widget");
      const token = tokenOf(req);
      if (token) limit(reply, `widget-visitor:${token.slice(0, 16)}`, opts.sendsPerVisitorPerMin ?? 20, "You are sending messages too quickly");
      return reply.code(201).send(await visitors.send(t, token, req.body));
    });
  };
}
