import { eq, sql } from "drizzle-orm";
import { schema, withWorkspace, type Db } from "@tickzy/db";
import { changeStatus } from "./domain.ts";

/** Resolved issues close after this many days (FR-6 MVP; fixed — ADR-050). */
export const AUTO_CLOSE_AFTER_DAYS = 7;
/** How often the worker looks for issues to close. */
export const AUTO_CLOSE_INTERVAL_MS = 10 * 60_000;

/**
 * Built-in auto-close (T-404b, ADR-050): issues still resolved `AUTO_CLOSE_AFTER_DAYS` after they were resolved move
 * to the workspace's default Closed status, by the `system` actor with `automation: "auto_close"` — through the same
 * `changeStatus` as a person's change (timeline, version, SLA timers, outbox). Candidates come from
 * `issues_auto_close_due` (ADR-022 registry, ids only); each is re-checked under a row lock in its own tenant
 * transaction, so a customer who wrote meanwhile (issue reopened) or a concurrent run never closes twice or wrongly.
 * One issue failing does not stop the others.
 */
export async function runAutoClose(db: Db, now: Date = new Date(), opts: { limit?: number; log?: (msg: string, err?: unknown) => void } = {}): Promise<{ closed: number; failed: number }> {
  const cutoff = new Date(now.getTime() - AUTO_CLOSE_AFTER_DAYS * 86_400_000);
  const due = (await db.execute(sql`SELECT workspace_id, issue_id FROM issues_auto_close_due(${cutoff.toISOString()}::timestamptz, ${opts.limit ?? 200})`)).rows as { workspace_id: string; issue_id: string }[];
  let closed = 0;
  let failed = 0;
  for (const d of due) {
    try {
      const done = await withWorkspace(db, { workspaceId: d.workspace_id }, async (tx) => {
        const [issue] = await tx.select().from(schema.issues).where(eq(schema.issues.id, d.issue_id)).for("update");
        if (!issue || issue.statusCategory !== "resolved" || !issue.resolvedAt || issue.resolvedAt > cutoff) return false;
        await changeStatus(tx, d.workspace_id, { type: "system", id: null }, issue.id, { category: "closed" }, { now, automation: "auto_close" });
        return true;
      });
      if (done) closed++;
    } catch (err) {
      failed++;
      opts.log?.(`auto-close failed for issue ${d.issue_id}`, err);
    }
  }
  return { closed, failed };
}
