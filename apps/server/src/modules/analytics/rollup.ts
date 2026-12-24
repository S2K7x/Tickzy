import { sql } from "drizzle-orm";
import { withWorkspace, type Db, type Tx } from "@tickzy/db";

/** How often the worker recomputes the days marked dirty (ADR-052). */
export const METRICS_ROLLUP_INTERVAL_MS = 60_000;

/** Largest value stored in the duration arrays (int4); longer durations are capped (≈ 68 years). */
const MAX_SECONDS = 2_147_483_647;

/**
 * Recomputes one workspace's `metrics_daily` rows for one UTC day from the issues and SLA timers as they are now
 * (definitions: docs/blueprint/metrics-definitions.md). Runs inside the caller's tenant transaction, under an advisory
 * lock per (workspace, day), and first deletes that day's dirty marks: marks written by transactions that commit
 * later stay and cause another (harmless) recompute.
 */
export async function recomputeDay(tx: Tx, workspaceId: string, day: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`metrics:${workspaceId}:${day}`}))`);
  await tx.execute(sql`DELETE FROM metrics_dirty WHERE workspace_id = ${workspaceId} AND day = ${day}::date`);
  await tx.execute(sql`DELETE FROM metrics_daily WHERE workspace_id = ${workspaceId} AND day = ${day}::date`);
  const secs = (to: ReturnType<typeof sql>, from: ReturnType<typeof sql>) =>
    sql`least(greatest(round(extract(epoch FROM ${to} - ${from})), 0), ${MAX_SECONDS})::int`;
  await tx.execute(sql`
    WITH b AS (SELECT (${day}::date)::timestamp AT TIME ZONE 'UTC' AS lo, (${day}::date + 1)::timestamp AT TIME ZONE 'UTC' AS hi),
    c AS (
      SELECT i.channel_kind AS channel, count(*)::int AS n FROM issues i, b
      WHERE i.workspace_id = ${workspaceId} AND i.created_at >= b.lo AND i.created_at < b.hi AND i.status_category <> 'ignored' AND i.merged_into_issue_id IS NULL
      GROUP BY 1),
    f AS (
      SELECT i.channel_kind AS channel, count(*)::int AS n, array_agg(${secs(sql`i.first_response_at`, sql`i.created_at`)} ORDER BY i.id) AS s FROM issues i, b
      WHERE i.workspace_id = ${workspaceId} AND i.first_response_at >= b.lo AND i.first_response_at < b.hi AND i.status_category <> 'ignored' AND i.merged_into_issue_id IS NULL
      GROUP BY 1),
    r AS (
      SELECT i.channel_kind AS channel, count(*)::int AS n, array_agg(${secs(sql`coalesce(i.resolved_at, i.closed_at)`, sql`i.created_at`)} ORDER BY i.id) AS s FROM issues i, b
      WHERE i.workspace_id = ${workspaceId} AND i.status_category IN ('resolved', 'closed') AND i.merged_into_issue_id IS NULL
        AND coalesce(i.resolved_at, i.closed_at) >= b.lo AND coalesce(i.resolved_at, i.closed_at) < b.hi
      GROUP BY 1),
    s AS (
      SELECT i.channel_kind AS channel,
        count(*) FILTER (WHERE t.metric = 'first_response' AND t.state = 'achieved')::int AS frm,
        count(*) FILTER (WHERE t.metric = 'first_response' AND t.state = 'breached')::int AS frx,
        count(*) FILTER (WHERE t.metric = 'next_response' AND t.state = 'achieved')::int AS nrm,
        count(*) FILTER (WHERE t.metric = 'next_response' AND t.state = 'breached')::int AS nrx,
        count(*) FILTER (WHERE t.metric = 'follow_up' AND t.state = 'achieved')::int AS fum,
        count(*) FILTER (WHERE t.metric = 'follow_up' AND t.state = 'breached')::int AS fux,
        count(*) FILTER (WHERE t.metric = 'resolution' AND t.state = 'achieved')::int AS rsm,
        count(*) FILTER (WHERE t.metric = 'resolution' AND t.state = 'breached')::int AS rsx
      FROM sla_targets t JOIN issues i ON i.workspace_id = t.workspace_id AND i.id = t.issue_id, b
      WHERE t.workspace_id = ${workspaceId} AND t.state IN ('achieved', 'breached') AND t.finished_at >= b.lo AND t.finished_at < b.hi
        AND i.status_category <> 'ignored'
      GROUP BY 1),
    ch AS (SELECT channel FROM c UNION SELECT channel FROM f UNION SELECT channel FROM r UNION SELECT channel FROM s)
    INSERT INTO metrics_daily (workspace_id, day, channel, created, first_responses, first_response_seconds, resolved, resolution_seconds,
      sla_first_response_met, sla_first_response_missed, sla_next_response_met, sla_next_response_missed,
      sla_follow_up_met, sla_follow_up_missed, sla_resolution_met, sla_resolution_missed)
    SELECT ${workspaceId}, ${day}::date, ch.channel, coalesce(c.n, 0), coalesce(f.n, 0), coalesce(f.s, '{}'), coalesce(r.n, 0), coalesce(r.s, '{}'),
      coalesce(s.frm, 0), coalesce(s.frx, 0), coalesce(s.nrm, 0), coalesce(s.nrx, 0), coalesce(s.fum, 0), coalesce(s.fux, 0), coalesce(s.rsm, 0), coalesce(s.rsx, 0)
    FROM ch LEFT JOIN c USING (channel) LEFT JOIN f USING (channel) LEFT JOIN r USING (channel) LEFT JOIN s USING (channel)`);
}

/**
 * The worker's rollup run (ADR-052): takes up to `limit` (workspace, day) pairs from `metrics_dirty_pending` (ADR-022
 * registry, cross-tenant, pairs only) and recomputes each in its own tenant transaction. One failing day is logged and
 * does not stop the others (its marks stay, so it is retried next run). Marks of deleted workspaces are dropped.
 */
export async function runMetricsRollup(db: Db, opts: { limit?: number; log?: (msg: string, err?: unknown) => void } = {}): Promise<{ days: number; failed: number }> {
  await db.execute(sql`SELECT metrics_dirty_drop_orphans()`);
  const pending = (await db.execute(sql`SELECT workspace_id, to_char(day, 'YYYY-MM-DD') AS day FROM metrics_dirty_pending(${opts.limit ?? 500})`)).rows as { workspace_id: string; day: string }[];
  let days = 0;
  let failed = 0;
  for (const p of pending) {
    try {
      await withWorkspace(db, { workspaceId: p.workspace_id }, (tx) => recomputeDay(tx, p.workspace_id, p.day));
      days++;
    } catch (err) {
      failed++;
      opts.log?.(`metrics rollup failed for ${p.workspace_id} ${p.day}`, err);
    }
  }
  return { days, failed };
}
