import { eq } from "drizzle-orm";
import { AppError, newId, normalizeDomain, PUBLIC_EMAIL_DOMAINS } from "@tickzy/shared";
import { schema, withWorkspace, type Db, type Tx } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";
import { isUniqueViolation } from "../../lib/pg-errors.ts";
import { PostmarkAccountError, type PostmarkAccountClient, type PostmarkDomain } from "../../lib/postmark-account.ts";

/**
 * Custom sending domains (T-303b-1, ADR-037; threat model §6.3, TM-13). An admin adds the workspace's domain; we
 * register it in the operator's Postmark account and show the DKIM (TXT) and Return-Path (CNAME) records to publish.
 * Replies use the domain only once Postmark reports DKIM verified — never an unverified From domain. Admin-only
 * (channels:manage), every change audited.
 */
export interface DnsRecord { type: "TXT" | "CNAME"; host: string; value: string; purpose: "dkim" | "return_path"; verified: boolean }
export interface SendingDomainDto {
  id: string; domain: string; from_address: string; status: "pending" | "verified";
  dns_records: DnsRecord[]; last_checked_at: string | null; verified_at: string | null; created_at: string;
}
type Row = typeof schema.sendingDomains.$inferSelect;

const RETURN_PATH_LABEL = "pm-bounces";
/** The part before the @: 1–64 of a-z 0-9 . _ + -, starting and ending with a letter or digit (same rule as the DB CHECK). */
const validLocalPart = (s: string) => s.length >= 1 && s.length <= 64 && /^[a-z0-9._+-]+$/.test(s) && /^[a-z0-9]/.test(s) && /[a-z0-9]$/.test(s);

export const toDto = (r: Row): SendingDomainDto => ({
  id: r.id, domain: r.domain, from_address: `${r.fromLocalPart}@${r.domain}`, status: r.dkimVerified ? "verified" : "pending",
  dns_records: [
    ...(r.dkimHost && r.dkimValue ? [{ type: "TXT" as const, host: r.dkimHost, value: r.dkimValue, purpose: "dkim" as const, verified: r.dkimVerified }] : []),
    ...(r.returnPathDomain && r.returnPathCname ? [{ type: "CNAME" as const, host: r.returnPathDomain, value: r.returnPathCname, purpose: "return_path" as const, verified: r.returnPathVerified }] : []),
  ],
  last_checked_at: r.lastCheckedAt?.toISOString() ?? null, verified_at: r.verifiedAt?.toISOString() ?? null, created_at: r.createdAt.toISOString(),
});

const fromProvider = (d: PostmarkDomain) => ({
  dkimHost: d.dkimHost, dkimValue: d.dkimValue, dkimVerified: d.dkimVerified,
  returnPathDomain: d.returnPathDomain, returnPathCname: d.returnPathCname, returnPathVerified: d.returnPathVerified,
});

async function audit(tx: Tx, ctx: MemberContext, action: string, id: string, metadata: Record<string, unknown>) {
  await tx.insert(schema.auditLog).values({ id: newId("auditLog"), workspaceId: ctx.workspaceId, actorType: ctx.actor.type, actorId: ctx.actor.id, action, targetType: "sending_domain", targetId: id, metadata });
}

/** The verified sender a workspace's replies use, or null (then the operator's sender). */
export async function verifiedSender(tx: Tx): Promise<{ address: string; domain: string } | null> {
  const [row] = await tx.select().from(schema.sendingDomains).limit(1);
  return row?.dkimVerified ? { address: `${row.fromLocalPart}@${row.domain}`, domain: row.domain } : null;
}

export function createSendingDomainService(db: Db, opts: { client: PostmarkAccountClient | null; operatorDomains: string[] }) {
  const reserved = opts.operatorDomains.map((d) => d.toLowerCase());
  const requireClient = () => {
    if (!opts.client) throw new AppError("conflict", "Custom sending domains are not configured on this server (POSTMARK_ACCOUNT_TOKEN).");
    return opts.client;
  };
  const current = async (tx: Tx) => (await tx.select().from(schema.sendingDomains).limit(1))[0] ?? null;

  return {
    configured: () => !!opts.client,

    get: (ctx: MemberContext) => withWorkspace(db, ctx, async (tx) => {
      const row = await current(tx);
      return { configured: !!opts.client, domain: row ? toDto(row) : null };
    }),

    create: async (ctx: MemberContext, input: { domain: string; from_local_part?: string | undefined }) => {
      const client = requireClient();
      const domain = normalizeDomain(input.domain);
      if (!domain || input.domain.trim().toLowerCase().startsWith("www.")) throw new AppError("validation_failed", "Enter a domain name like example.com", [{ path: "domain", issue: "invalid" }]);
      if (PUBLIC_EMAIL_DOMAINS.has(domain)) throw new AppError("validation_failed", "Public email providers cannot be used as a sending domain; use your company's domain.", [{ path: "domain", issue: "public" }]);
      if (reserved.some((r) => domain === r || domain.endsWith(`.${r}`) || r.endsWith(`.${domain}`))) {
        throw new AppError("validation_failed", "This domain is reserved for Tickzy's own email.", [{ path: "domain", issue: "reserved" }]);
      }
      const local = (input.from_local_part ?? "support").trim().toLowerCase();
      if (!validLocalPart(local)) throw new AppError("validation_failed", "Use letters, digits, dots, dashes or plus signs before the @", [{ path: "from_local_part", issue: "invalid" }]);
      if (await withWorkspace(db, ctx, current)) throw new AppError("conflict", "This workspace already has a sending domain; remove it first.");

      let provider: PostmarkDomain;
      try {
        provider = await client.createDomain(domain, `${RETURN_PATH_LABEL}.${domain}`);
      } catch (err) {
        if (err instanceof PostmarkAccountError && err.errorCode === 512) throw new AppError("conflict", "This domain is already registered with Tickzy. If it is yours, contact support.");
        if (err instanceof PostmarkAccountError && (err.errorCode === 503 || err.errorCode === 516 || err.errorCode === 522)) {
          throw new AppError("validation_failed", "The email provider refused this domain (public or invalid).", [{ path: "domain", issue: "refused" }]);
        }
        throw err;
      }
      try {
        return await withWorkspace(db, ctx, async (tx) => {
          const [row] = await tx.insert(schema.sendingDomains).values({
            id: newId("sendingDomain"), workspaceId: ctx.workspaceId, domain, fromLocalPart: local, providerDomainId: provider.id, ...fromProvider(provider),
          }).returning();
          await audit(tx, ctx, "sending_domain.created", row!.id, { domain, from_local_part: local });
          return toDto(row!);
        });
      } catch (err) {
        // Not stored (a concurrent add, or the domain taken meanwhile): undo the registration at the provider.
        await client.deleteDomain(provider.id).catch(() => undefined);
        if (isUniqueViolation(err)) throw new AppError("conflict", "This domain is already registered with Tickzy. If it is yours, contact support.");
        throw err;
      }
    },

    /** Asks the provider to check the DNS records now (the customer clicks "Verify"). */
    verify: async (ctx: MemberContext) => {
      const client = requireClient();
      const row = await withWorkspace(db, ctx, current);
      if (!row) throw new AppError("not_found", "No sending domain");
      let d = await client.verifyDkim(row.providerDomainId);
      // A missing CNAME is reported as an error (523): not verified yet, not a failure of the check itself.
      d = await client.verifyReturnPath(row.providerDomainId).catch((err) => {
        if (err instanceof PostmarkAccountError && err.status === 422) return d;
        throw err;
      });
      return withWorkspace(db, ctx, async (tx) => {
        const newlyVerified = d.dkimVerified && !row.dkimVerified;
        const [updated] = await tx.update(schema.sendingDomains).set({
          ...fromProvider(d), lastCheckedAt: new Date(), ...(newlyVerified ? { verifiedAt: new Date() } : {}),
        }).where(eq(schema.sendingDomains.id, row.id)).returning();
        if (!updated) throw new AppError("not_found", "No sending domain");
        if (newlyVerified) await audit(tx, ctx, "sending_domain.verified", row.id, { domain: row.domain });
        return toDto(updated);
      });
    },

    update: (ctx: MemberContext, input: { from_local_part: string }) => withWorkspace(db, ctx, async (tx) => {
      const local = input.from_local_part.trim().toLowerCase();
      if (!validLocalPart(local)) throw new AppError("validation_failed", "Use letters, digits, dots, dashes or plus signs before the @", [{ path: "from_local_part", issue: "invalid" }]);
      const [row] = await tx.update(schema.sendingDomains).set({ fromLocalPart: local }).returning();
      if (!row) throw new AppError("not_found", "No sending domain");
      await audit(tx, ctx, "sending_domain.updated", row.id, { from_local_part: local });
      return toDto(row);
    }),

    remove: async (ctx: MemberContext) => {
      const row = await withWorkspace(db, ctx, current);
      if (!row) throw new AppError("not_found", "No sending domain");
      if (opts.client) {
        await opts.client.deleteDomain(row.providerDomainId).catch((err) => {
          // Already gone at the provider (deleted by hand): still remove it here.
          if (err instanceof PostmarkAccountError && (err.status === 404 || err.errorCode === 510)) return;
          throw err;
        });
      }
      await withWorkspace(db, ctx, async (tx) => {
        await tx.delete(schema.sendingDomains).where(eq(schema.sendingDomains.id, row.id));
        await audit(tx, ctx, "sending_domain.removed", row.id, { domain: row.domain });
      });
    },
  };
}
