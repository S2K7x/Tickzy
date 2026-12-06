import { eq, sql } from "drizzle-orm";
import { settle } from "@tickzy/shared/sla";
import { schema, withWorkspace, type Db } from "@tickzy/db";
import { announce } from "./engine.ts";

/** How often the worker checks for due SLA timers. */
export const SLA_CHECK_INTERVAL_MS = 30_000;

/**
 * The SLA checker (T-402a, ADR-011/046): running timers whose deadline passed become `breached` (finished at the
 * deadline), and timers past their warning time are warned — each exactly once (row lock + state/warned_at checks, so
 * concurrent checkers and repeated runs never announce twice). Due timers come from `sla_targets_due` (ADR-022
 * registry, ids only); each is handled in its own tenant transaction.
 */
export async function runSlaChecks(db: Db, now: Date = new Date(), limit = 200): Promise<{ breached: number; warned: number }> {
  const due = (await db.execute(sql`SELECT workspace_id, target_id FROM sla_targets_due(${now.toISOString()}::timestamptz, ${limit})`)).rows as { workspace_id: string; target_id: string }[];
  let breached = 0;
  let warned = 0;
  for (const d of due) {
    const r = await withWorkspace(db, { workspaceId: d.workspace_id }, async (tx) => {
      const [row] = await tx.select().from(schema.slaTargets).where(eq(schema.slaTargets.id, d.target_id)).for("update");
      if (!row || row.state !== "running" || !row.dueAt) return null;
      const t = settle({ metric: row.metric, state: row.state, targetMs: row.targetMs, startedAt: row.startedAt.getTime(), consumedMs: row.consumedMs,
        resumedAt: row.resumedAt?.getTime() ?? null, dueAt: row.dueAt.getTime(), finishedAt: null }, now.getTime());
      if (t.state === "breached") {
        await tx.update(schema.slaTargets).set({ state: "breached", consumedMs: t.consumedMs, resumedAt: null, dueAt: null, warnAt: null, finishedAt: new Date(t.finishedAt!), updatedAt: now })
          .where(eq(schema.slaTargets.id, row.id));
        await announce(tx, d.workspace_id, row.issueId, "sla.breached", row.id, row.metric, t.finishedAt);
        return "breached" as const;
      }
      if (!row.warnedAt && row.warnAt && row.warnAt <= now) {
        await tx.update(schema.slaTargets).set({ warnedAt: now, updatedAt: now }).where(eq(schema.slaTargets.id, row.id));
        await announce(tx, d.workspace_id, row.issueId, "sla.warning", row.id, row.metric, row.dueAt.getTime());
        return "warned" as const;
      }
      return null;
    });
    if (r === "breached") breached++;
    if (r === "warned") warned++;
  }
  return { breached, warned };
}
