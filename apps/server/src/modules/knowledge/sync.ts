import { createHash } from "node:crypto";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { newId } from "@tickzy/shared";
import { schema, withWorkspace, type Db, type KnowledgeRun, type Tx } from "@tickzy/db";
import { chunkPage, type Chunk } from "./chunk.ts";
import { CRAWL_LIMITS, crawlSite, type CrawlLimits, type Fetch } from "./crawl.ts";
import type { Page } from "./html.ts";

/**
 * One run over a knowledge source (T-504a, ADR-063): reads the site and brings the stored pages in line with it. Pages
 * are saved one by one, each in its own short transaction, and only while this run is still the source's current one.
 * A page whose text is unchanged keeps its passages. Pages that are gone are removed; when we cannot tell (the site
 * had trouble, or the run stopped early), what was read before stays.
 */
export interface SyncDeps { db: Db; log?: (msg: string, err?: unknown) => void; fetch?: Fetch; limits?: Partial<CrawlLimits>; sleep?: (ms: number) => Promise<void>; allowHttp?: boolean }
export interface SyncRef { workspaceId: string; sourceId: string; syncId: string; finalAttempt: boolean }
export type SyncResult = { status: "ready" | "failed" | "superseded" };

const src = schema.knowledgeSources;
const doc = schema.knowledgeDocuments;

/** The source, locked, if this run may still write to it. */
async function current(tx: Tx, ref: SyncRef) {
  const [row] = await tx.select().from(src).where(and(eq(src.id, ref.sourceId), eq(src.syncId, ref.syncId), inArray(src.status, ["pending", "syncing"]))).for("no key update");
  return row ?? null;
}

const hashOf = (title: string, chunks: Chunk[]) => createHash("sha256").update(JSON.stringify([title, chunks.map((c) => [c.heading, c.text])])).digest("hex");

type Saved = "saved" | "duplicate" | "superseded";
async function savePage(db: Db, ref: SyncRef, url: string, page: Pick<Page, "title">, chunks: Chunk[]): Promise<Saved> {
  const contentHash = hashOf(page.title, chunks);
  return withWorkspace(db, ref, async (tx): Promise<Saved> => {
    if (!(await current(tx, ref))) return "superseded";
    // The same page under two addresses is read once, or the AI would find everything twice.
    const [twin] = await tx.select({ id: doc.id }).from(doc)
      .where(and(eq(doc.sourceId, ref.sourceId), eq(doc.contentHash, contentHash), eq(doc.syncId, ref.syncId), ne(doc.url, url))).limit(1);
    if (twin) return "duplicate";
    const [before] = await tx.select().from(doc).where(and(eq(doc.sourceId, ref.sourceId), eq(doc.url, url)));
    const now = new Date();
    if (before?.contentHash === contentHash) {
      await tx.update(doc).set({ syncId: ref.syncId, fetchedAt: now }).where(eq(doc.id, before.id));
      return "saved";
    }
    const id = before?.id ?? newId("knowledgeDocument");
    const values = { title: page.title, contentHash, characters: chunks.reduce((n, c) => n + c.text.length, 0), syncId: ref.syncId, fetchedAt: now, changedAt: now };
    if (before) {
      await tx.update(doc).set(values).where(eq(doc.id, id));
      await tx.delete(schema.knowledgeChunks).where(eq(schema.knowledgeChunks.documentId, id));
    } else {
      await tx.insert(doc).values({ id, workspaceId: ref.workspaceId, sourceId: ref.sourceId, url, ...values });
    }
    await tx.insert(schema.knowledgeChunks).values(chunks.map((c, ordinal) => ({ id: newId("knowledgeChunk"), workspaceId: ref.workspaceId, documentId: id, ordinal, heading: c.heading, text: c.text })));
    return "saved";
  });
}

const finish = (db: Db, ref: SyncRef, write: (tx: Tx) => Promise<Partial<typeof src.$inferInsert>>) => withWorkspace(db, ref, async (tx) => {
  if (!(await current(tx, ref))) return false;
  const now = new Date();
  await tx.update(src).set({ ...(await write(tx)), syncChangedAt: now }).where(eq(src.id, ref.sourceId));
  return true;
});

export async function syncSource(deps: SyncDeps, ref: SyncRef): Promise<SyncResult> {
  const { db } = deps;
  const limits = { ...CRAWL_LIMITS, ...deps.limits };
  try {
    const source = await withWorkspace(db, ref, async (tx) => {
      const row = await current(tx, ref);
      if (row) await tx.update(src).set({ status: "syncing", syncChangedAt: new Date() }).where(eq(src.id, row.id));
      return row;
    });
    if (!source) return { status: "superseded" };
    const duplicates: string[] = [];
    const cut: KnowledgeRun["problems"] = [];
    const result = await crawlSite({
      start: source.url, limits, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}), ...(deps.allowHttp ? { allowHttp: true } : {}),
      handlers: {
        async page(url, page) {
          const { chunks, truncated } = chunkPage(page.sections);
          if (truncated && !page.truncated) cut.push({ url, reason: "cut" });
          const saved = await savePage(db, ref, url, page, chunks);
          if (saved === "duplicate") duplicates.push(url);
          return saved !== "superseded";
        },
      },
    });
    if (result.status === "aborted") return { status: "superseded" };
    if (result.status === "failed") {
      const done = await finish(db, ref, async () => ({ status: "failed", error: result.reason }));
      return { status: done ? "failed" : "superseded" };
    }
    const { run, skipped } = result;
    const done = await finish(db, ref, async (tx) => {
      const stale = and(eq(doc.sourceId, ref.sourceId), ne(doc.syncId, ref.syncId));
      if (!run.stopped && !skipped.some((s) => s.temporary)) {
        // The whole site was seen: what was not read again no longer exists.
        await tx.delete(doc).where(stale);
      } else {
        const gone = [...duplicates, ...skipped.filter((s) => !s.temporary).map((s) => s.url)];
        if (gone.length) await tx.delete(doc).where(and(stale, inArray(doc.url, gone)));
        // Pages kept from earlier runs never take a source over its limit.
        await tx.execute(sql`DELETE FROM ${doc} WHERE id IN (SELECT id FROM ${doc} WHERE source_id = ${ref.sourceId} ORDER BY fetched_at DESC, id OFFSET ${limits.pages})`);
      }
      return { status: "ready", error: null, lastSyncedAt: new Date(), lastRun: { ...run, pages_read: run.pages_read - duplicates.length, problems: [...run.problems, ...cut].slice(0, limits.problems) } };
    });
    return { status: done ? "ready" : "superseded" };
  } catch (err) {
    // A fault of ours. The queue tries again; after the last attempt the source says so instead of "syncing" for ever.
    if (!ref.finalAttempt) throw err;
    deps.log?.(`knowledge sync failed for source ${ref.sourceId}`, err);
    await finish(db, ref, async () => ({ status: "failed", error: "internal" }));
    return { status: "failed" };
  }
}
