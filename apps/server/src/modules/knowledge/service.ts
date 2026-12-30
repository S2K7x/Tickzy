import { and, asc, count, eq, gt, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { AppError, newId } from "@tickzy/shared";
import { schema, withWorkspace, type Db, type Tx } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";
import { decodeKeyset, encodeKeyset } from "../../lib/keyset.ts";
import { isUniqueViolation } from "../../lib/pg-errors.ts";
import { canonical, CRAWL_LIMITS } from "./crawl.ts";

/** Knowledge sources (T-504a, FR-8.1, ADR-063): websites the AI may answer from. `knowledge:manage`, audited. */
export const MAX_SOURCES = 10;
/** A run that has shown no sign of an end for this long died with its worker, and may be started again. */
export const SYNC_STUCK_MS = 2 * CRAWL_LIMITS.timeMs;

const VISIBILITY = ["public", "internal"] as const;
const Name = z.string().trim().min(1).max(120).transform((s) => s.replace(/\s+/g, " "));
/** Only what a public website looks like. Where the name leads is checked at every request (`safeFetch`). */
const SiteUrl = z.string().trim().max(1000).transform((raw, ctx) => {
  const fail = (message: string) => { ctx.addIssue({ code: "custom", message }); return z.NEVER; };
  let u: URL;
  try { u = canonical(raw); } catch { return fail("Enter a full address, like https://docs.example.com"); }
  if (u.protocol !== "https:") return fail("The address must start with https://");
  if (u.username || u.password) return fail("The address must not contain a user name or password");
  if (!u.hostname.includes(".") || /^[\d.]+$|^\[/.test(u.hostname)) return fail("Enter the address of a public website");
  if (u.href.length > 1000) return fail("The address is too long");
  return u.href;
});

export const SourceInput = z.object({ url: SiteUrl, name: Name.optional(), visibility: z.enum(VISIBILITY).default("public") }).strict();
export const SourcePatch = z.object({ name: Name.optional(), visibility: z.enum(VISIBILITY).optional() }).strict();

export const SourceDto = z.object({
  id: z.string(), kind: z.enum(["website"]), name: z.string(), url: z.string(), visibility: z.enum(VISIBILITY),
  status: z.enum(["pending", "syncing", "ready", "failed"]),
  /** Why the last run failed; pages read before are kept. */
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  /** Whether it may be read again now: not while it is being read, unless that run died with its worker. */
  can_sync: z.boolean(),
  documents: z.number(),
  last_synced_at: z.string().nullable(),
  last_run: z.object({
    pages_read: z.number(), pages_skipped: z.number(), stopped: z.enum(["page_limit", "time_limit", "text_limit", "site_unavailable"]).nullable(),
    problems: z.array(z.object({ url: z.string(), reason: z.string(), message: z.string() })),
  }).nullable(),
  created_at: z.string(),
});
export const DocumentDto = z.object({ id: z.string(), url: z.string(), title: z.string(), characters: z.number(), passages: z.number(), changed_at: z.string(), fetched_at: z.string() });

const REASONS: Record<string, string> = {
  robots: "The site's robots.txt does not allow reading it",
  noindex: "The page asks not to be indexed",
  redirected_away: "The address leads to another website or section",
  not_html: "This is not a web page",
  no_text: "No text was found. Pages that are built by scripts in the browser cannot be read yet",
  cut: "The page is very long; only its first part was read",
  timeout: "The site took too long to answer",
  unreachable: "The site could not be reached",
  site_unavailable: "The site is having trouble or asked us to slow down",
  too_large: "The page is too large",
  too_many_redirects: "The address redirects too many times",
  blocked_address: "The address is not on the public internet",
  internal: "Something went wrong on our side",
};
export const reasonText = (code: string) => (Object.hasOwn(REASONS, code) ? REASONS[code]! : /^http_\d{3}$/.test(code) ? `The site answered with error ${code.slice(5)}` : REASONS.internal!);

const src = schema.knowledgeSources;
const doc = schema.knowledgeDocuments;
type Row = typeof src.$inferSelect;

const beingRead = (r: Row) => (r.status === "pending" || r.status === "syncing") && Date.now() - r.syncChangedAt.getTime() < SYNC_STUCK_MS;

const toDto = (r: Row, documents: number): z.infer<typeof SourceDto> => ({
  id: r.id, kind: r.kind, name: r.name, url: r.url, visibility: r.visibility, status: r.status,
  error: r.status === "failed" && r.error ? { code: r.error, message: reasonText(r.error) } : null,
  can_sync: !beingRead(r), documents, last_synced_at: r.lastSyncedAt?.toISOString() ?? null,
  last_run: r.lastRun ? { ...r.lastRun, problems: r.lastRun.problems.map((p) => ({ ...p, message: reasonText(p.reason) })) } : null,
  created_at: r.createdAt.toISOString(),
});

const notFound = () => new AppError("not_found", "Knowledge source not found");
async function counts(tx: Tx, ids: string[]): Promise<Map<string, number>> {
  if (!ids.length) return new Map();
  const rows = await tx.select({ id: doc.sourceId, n: count() }).from(doc).where(inArray(doc.sourceId, ids)).groupBy(doc.sourceId);
  return new Map(rows.map((r) => [r.id, r.n]));
}
const one = async (tx: Tx, row: Row) => toDto(row, (await counts(tx, [row.id])).get(row.id) ?? 0);
async function locked(tx: Tx, id: string): Promise<Row> {
  const [row] = await tx.select().from(src).where(eq(src.id, id)).for("update");
  if (!row) throw notFound();
  return row;
}
const audit = (tx: Tx, ctx: MemberContext, action: string, targetId: string, metadata: Record<string, unknown>) =>
  tx.insert(schema.auditLog).values({ id: newId("auditLog"), workspaceId: ctx.workspaceId, actorType: ctx.actor.type, actorId: ctx.actor.id, action, targetType: "knowledge_source", targetId, metadata });
const requestSync = (tx: Tx, workspaceId: string, sourceId: string, syncId: string) =>
  tx.insert(schema.outbox).values({ workspaceId, type: "knowledge.sync_requested", payload: { source_id: sourceId, sync_id: syncId } });

export function createKnowledgeService(db: Db) {
  return {
    list: (ctx: MemberContext) => withWorkspace(db, ctx, async (tx) => {
      const rows = await tx.select().from(src).orderBy(asc(sql`lower(${src.name})`), asc(src.id));
      const n = await counts(tx, rows.map((r) => r.id));
      return { data: rows.map((r) => toDto(r, n.get(r.id) ?? 0)), limit: MAX_SOURCES };
    }),

    get: (ctx: MemberContext, id: string) => withWorkspace(db, ctx, async (tx) => {
      const [row] = await tx.select().from(src).where(eq(src.id, id));
      if (!row) throw notFound();
      return one(tx, row);
    }),

    async create(ctx: MemberContext, input: z.infer<typeof SourceInput>) {
      try {
        return await withWorkspace(db, ctx, async (tx) => {
          // Two people adding at once must not get past the limit together.
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`knowledge:${ctx.workspaceId}`}, 0))`);
          const [have] = await tx.select({ n: count() }).from(src);
          if (have!.n >= MAX_SOURCES) throw new AppError("conflict", `A workspace can have up to ${MAX_SOURCES} knowledge sources`);
          const id = newId("knowledgeSource");
          const syncId = newId("knowledgeSync");
          const [row] = await tx.insert(src).values({
            id, workspaceId: ctx.workspaceId, kind: "website", name: input.name ?? new URL(input.url).hostname.slice(0, 120), url: input.url,
            visibility: input.visibility, syncId, syncChangedAt: new Date(), createdBy: ctx.actor.id,
          }).returning();
          await requestSync(tx, ctx.workspaceId, id, syncId);
          await audit(tx, ctx, "knowledge_source.created", id, { url: input.url, name: row!.name, visibility: input.visibility });
          return toDto(row!, 0);
        });
      } catch (err) {
        if (isUniqueViolation(err, "knowledge_sources_url_uniq")) throw new AppError("conflict", "This address is already a knowledge source", [{ path: "url", issue: "exists" }]);
        throw err;
      }
    },

    update: (ctx: MemberContext, id: string, patch: z.infer<typeof SourcePatch>) => withWorkspace(db, ctx, async (tx) => {
      const before = await locked(tx, id);
      const changes = Object.fromEntries((["name", "visibility"] as const).filter((k) => patch[k] !== undefined && patch[k] !== before[k]).map((k) => [k, { from: before[k], to: patch[k] }]));
      if (!Object.keys(changes).length) return one(tx, before);
      const [row] = await tx.update(src).set({ ...patch, updatedAt: new Date() }).where(eq(src.id, id)).returning();
      await audit(tx, ctx, "knowledge_source.updated", id, { changes });
      return one(tx, row!);
    }),

    /** Removes the source with every page and passage read from it; a run in progress ends at its next page. */
    remove: (ctx: MemberContext, id: string) => withWorkspace(db, ctx, async (tx) => {
      const row = await locked(tx, id);
      await tx.delete(src).where(eq(src.id, id));
      await audit(tx, ctx, "knowledge_source.deleted", id, { url: row.url, name: row.name });
    }),

    sync: (ctx: MemberContext, id: string) => withWorkspace(db, ctx, async (tx) => {
      const before = await locked(tx, id);
      if (beingRead(before)) throw new AppError("conflict", "This source is already being read");
      const syncId = newId("knowledgeSync");
      const [row] = await tx.update(src).set({ status: "pending", error: null, syncId, syncChangedAt: new Date() }).where(eq(src.id, id)).returning();
      await requestSync(tx, ctx.workspaceId, id, syncId);
      return one(tx, row!);
    }),

    documents: (ctx: MemberContext, id: string, page: { cursor?: string | undefined; limit: number }) => withWorkspace(db, ctx, async (tx) => {
      const [row] = await tx.select({ id: src.id }).from(src).where(eq(src.id, id));
      if (!row) throw notFound();
      const from = decodeKeyset(page.cursor, 1);
      const rows = await tx.select({
        id: doc.id, url: doc.url, title: doc.title, characters: doc.characters, changedAt: doc.changedAt, fetchedAt: doc.fetchedAt,
        // Table names in full: drizzle leaves them out here, and the subquery would compare a passage with itself.
        passages: sql<number>`(SELECT count(*)::int FROM knowledge_chunks c WHERE c.workspace_id = knowledge_documents.workspace_id AND c.document_id = knowledge_documents.id)`,
      }).from(doc).where(and(eq(doc.sourceId, id), ...(from ? [gt(doc.url, String(from[0]))] : []))).orderBy(asc(doc.url)).limit(page.limit + 1);
      const data = rows.slice(0, page.limit);
      return {
        data: data.map((d) => ({ id: d.id, url: d.url, title: d.title, characters: d.characters, passages: d.passages, changed_at: d.changedAt.toISOString(), fetched_at: d.fetchedAt.toISOString() })),
        next_cursor: rows.length > page.limit ? encodeKeyset([data.at(-1)!.url]) : null,
      };
    }),
  };
}
