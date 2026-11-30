import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { schema, withWorkspace, type Db } from "@tickzy/db";
import type { ObjectStore } from "../../lib/storage.ts";
import { sniffType, type Scanner } from "../../lib/scanner.ts";

/**
 * Virus scan of one stored attachment (ADR-036). Runs in the worker (`scan-attachment` queue, retries with backoff):
 * - clean → `clean` with the sniffed type and sha256;
 * - infected → the object is deleted at once, state `infected` with the signature name;
 * - scanner/storage errors → rethrown for a retry; after the last attempt → `error` (never downloadable).
 * Bytes are read and scanned outside any database transaction.
 */
export async function scanAttachment(
  db: Db, store: ObjectStore, scanner: Scanner,
  job: { workspaceId: string; attachmentId: string; finalAttempt: boolean },
  log: (msg: string, err?: unknown) => void,
): Promise<"clean" | "infected" | "error" | "skipped"> {
  const ctx = { workspaceId: job.workspaceId };
  const [att] = await withWorkspace(db, ctx, (tx) => tx.select().from(schema.attachments).where(eq(schema.attachments.id, job.attachmentId)));
  if (!att || att.scanState !== "pending" || !att.objectKey) return "skipped";
  // Outcome + realtime announcement in one transaction (the open timeline refreshes: "Scanning…" → link/blocked).
  const record = (set: Partial<typeof schema.attachments.$inferInsert>) => withWorkspace(db, ctx, async (tx) => {
    await tx.update(schema.attachments).set({ ...set, scannedAt: new Date() }).where(eq(schema.attachments.id, att.id));
    const [m] = await tx.select({ issueId: schema.messages.issueId }).from(schema.messages).where(eq(schema.messages.id, att.messageId));
    await tx.insert(schema.outbox).values({ workspaceId: job.workspaceId, type: "attachment.scanned", payload: { attachment_id: att.id, message_id: att.messageId, issue_id: m?.issueId ?? null, state: set.scanState } });
  });
  try {
    const bytes = await store.get(att.objectKey);
    if (!bytes) {
      await record({ scanState: "error", scanDetail: "The stored file is missing." });
      return "error";
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const result = await scanner.scan(bytes);
    if (result.clean) {
      await record({ scanState: "clean", detectedType: sniffType(bytes), sha256, scanDetail: null });
      return "clean";
    }
    await store.delete(att.objectKey);
    await record({ scanState: "infected", sha256, scanDetail: `Malware detected: ${result.signature}`.slice(0, 300) });
    log(`attachment ${att.id} infected (${result.signature}); file deleted`);
    return "infected";
  } catch (err) {
    if (!job.finalAttempt) throw err;
    log(`attachment ${att.id} could not be scanned (giving up)`, err);
    await record({ scanState: "error", scanDetail: "The file could not be virus-scanned." });
    return "error";
  }
}
