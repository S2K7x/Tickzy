import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Db } from "@tickzy/db";
import { requireMember, WorkspaceHeader } from "../../http/auth.ts";
import { createEmailAddressService } from "./service.ts";
import { createSendingDomainService } from "./sending-domain.ts";
import { createRecipientService } from "./recipients.ts";
import type { SuppressionClient } from "../../lib/postmark.ts";
import type { PostmarkAccountClient } from "../../lib/postmark-account.ts";

const SendingDomain = z.object({
  id: z.string(), domain: z.string(), from_address: z.string(), status: z.enum(["pending", "verified"]),
  dns_records: z.array(z.object({ type: z.enum(["TXT", "CNAME"]), host: z.string(), value: z.string(), purpose: z.enum(["dkim", "return_path"]), verified: z.boolean() })),
  last_checked_at: z.string().nullable(), verified_at: z.string().nullable(), created_at: z.string(),
});
const LocalPart = z.string().trim().min(1).max(64);

const TYPES = ["customer", "community", "internal", "triage"] as const;
const Address = z.object({
  id: z.string(), address: z.string(), name: z.string(), endpoint_type: z.enum(TYPES), default_account_id: z.string().nullable(),
  status: z.enum(["active", "disabled"]), created_at: z.string(),
});

/** Forwarding addresses for inbound email (T-302a). Admins only (channels:manage). */
export function emailRoutes(db: Db, opts: { inboundDomain: string | undefined; postmarkAccount?: PostmarkAccountClient | null; suppressions?: SuppressionClient | null; operatorDomains?: string[] }) {
  const service = createEmailAddressService(db, opts.inboundDomain);
  const domains = createSendingDomainService(db, { client: opts.postmarkAccount ?? null, operatorDomains: opts.operatorDomains ?? [] });
  const recipients = createRecipientService(db, opts.suppressions ?? null);
  return async function routes(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>();
    r.get("/v1/channels/email/addresses", {
      schema: { tags: ["channels"], summary: "Forwarding addresses; `inbound_domain` is null when inbound email is not configured", headers: WorkspaceHeader,
        response: { 200: z.object({ inbound_domain: z.string().nullable(), data: z.array(Address) }) } },
    }, async (req) => service.list(await requireMember(db, req, "channels:manage")));
    r.post("/v1/channels/email/addresses", {
      schema: { tags: ["channels"], summary: "Create a forwarding address (409 when inbound email is not configured)", headers: WorkspaceHeader,
        body: z.object({ name: z.string().trim().min(1).max(200), endpoint_type: z.enum(TYPES).optional(), default_account_id: z.string().max(64).nullable().optional() }).strict(),
        response: { 201: Address } },
    }, async (req, reply) => reply.code(201).send(await service.create(await requireMember(db, req, "channels:manage"), req.body)));
    r.patch("/v1/channels/email/addresses/:id", {
      schema: { tags: ["channels"], summary: "Rename, retype, map to an account, disable or re-enable", headers: WorkspaceHeader, params: z.object({ id: z.string().max(64) }),
        body: z.object({ name: z.string().trim().min(1).max(200).optional(), endpoint_type: z.enum(TYPES).optional(), default_account_id: z.string().max(64).nullable().optional(), status: z.enum(["active", "disabled"]).optional() })
          .strict().refine((b) => Object.keys(b).length > 0, "empty patch"),
        response: { 200: Address } },
    }, async (req) => service.update(await requireMember(db, req, "channels:manage"), req.params.id, req.body));

    // Blocked recipients (T-303b-2b, ADR-058): only through a reply of this workspace that the provider refused.
    r.post("/v1/messages/:id/unblock-recipient", {
      schema: { tags: ["channels"], summary: "Ask the email provider to send to this undelivered reply's address again (it stopped after a bounce)", headers: WorkspaceHeader,
        params: z.object({ id: z.string().max(64) }), response: { 200: z.object({ message_id: z.string(), unblocked: z.literal(true) }) } },
    }, async (req) => recipients.unblock(await requireMember(db, req, "channels:manage"), req.params.id));

    // Custom sending domain (T-303b-1, ADR-037).
    r.get("/v1/channels/email/sending-domain", {
      schema: { tags: ["channels"], summary: "The workspace's sending domain and the DNS records to publish; `configured` is false when the server cannot register domains", headers: WorkspaceHeader,
        response: { 200: z.object({ configured: z.boolean(), domain: SendingDomain.nullable() }) } },
    }, async (req) => domains.get(await requireMember(db, req, "channels:manage")));
    r.post("/v1/channels/email/sending-domain", {
      schema: { tags: ["channels"], summary: "Add a sending domain (registered with the email provider; replies use it once DKIM is verified)", headers: WorkspaceHeader,
        body: z.object({ domain: z.string().trim().min(3).max(253), from_local_part: LocalPart.optional() }).strict(), response: { 201: SendingDomain } },
    }, async (req, reply) => reply.code(201).send(await domains.create(await requireMember(db, req, "channels:manage"), req.body)));
    r.post("/v1/channels/email/sending-domain/verify", {
      schema: { tags: ["channels"], summary: "Check the DNS records now", headers: WorkspaceHeader, response: { 200: SendingDomain } },
    }, async (req) => domains.verify(await requireMember(db, req, "channels:manage")));
    r.patch("/v1/channels/email/sending-domain", {
      schema: { tags: ["channels"], summary: "Change the address replies come from", headers: WorkspaceHeader, body: z.object({ from_local_part: LocalPart }).strict(), response: { 200: SendingDomain } },
    }, async (req) => domains.update(await requireMember(db, req, "channels:manage"), req.body));
    r.delete("/v1/channels/email/sending-domain", {
      schema: { tags: ["channels"], summary: "Remove the sending domain (replies go back to the default sender)", headers: WorkspaceHeader },
    }, async (req, reply) => { await domains.remove(await requireMember(db, req, "channels:manage")); return reply.code(204).send(); });
  };
}
