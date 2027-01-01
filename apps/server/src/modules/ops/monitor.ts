import { sql } from "drizzle-orm";
import type { Db } from "@tickzy/db";
import type { Metrics } from "../../lib/metrics.ts";

/**
 * Service monitor (T-605, ADR-066; limits explained in docs/operations/slo.md). Runs in the web process, so it also
 * notices a worker that stopped. A signal over its limit twice in a row is logged as an error, which reports it; again
 * every six hours while it lasts; and once more, as information, when it is over.
 */
export const LIMITS: Record<string, { above: number; means: string }> = {
  worker_silent_seconds: { above: 120, means: "the worker is not running: nothing is processed, sent or timed" },
  backup_age_seconds: { above: 30 * 3600, means: "the daily backup did not run" },
  outbox_oldest_seconds: { above: 60, means: "events wait to be handed to the job queue" },
  inbound_oldest_seconds: { above: 300, means: "customers' messages wait to become issues" },
  inbound_failed_last_hour: { above: 0, means: "customers' messages could not be processed (kept in inbound_events)" },
  delivery_oldest_seconds: { above: 900, means: "replies wait to be sent" },
  delivery_failed_last_hour: { above: 9, means: "many replies could not be sent" },
  sla_overdue_seconds: { above: 180, means: "SLA breaches are not being recorded" },
  queue_oldest_seconds: { above: 600, means: "background jobs wait too long" },
};
export const MONITOR_INTERVAL_MS = 60_000;
export const HEARTBEAT_INTERVAL_MS = 30_000;
const REMIND_MS = 6 * 60 * 60 * 1000;

export async function readSignals(db: Db): Promise<Map<string, number>> {
  const own = await db.execute<{ signal: string; value: number }>(sql`SELECT signal, value FROM ops_health()`);
  const queue = await db.execute<{ value: number }>(sql`SELECT coalesce(max(ready_oldest_seconds), 0)::float8 AS value FROM pgboss.queue WHERE ready_count > 0`);
  return new Map([...own.rows.map((r): [string, number] => [r.signal, Number(r.value)]), ["queue_oldest_seconds", Number(queue.rows[0]!.value)]]);
}

/** The worker's sign of life. */
export async function beat(db: Db): Promise<void> {
  await db.execute(sql`INSERT INTO ops_heartbeats (process) VALUES ('worker') ON CONFLICT (process) DO UPDATE SET seen_at = now()`);
}

export interface MonitorLog { error(fields: object, msg: string): void; info(fields: object, msg: string): void }

export function createMonitor(deps: { db: Db; log: MonitorLog; metrics?: Metrics | null; now?: () => number }) {
  const now = deps.now ?? Date.now;
  const state = new Map<string, { hits: number; alertedAt: number | null }>();
  const judge = (signal: string, over: boolean, fields: object, means: string) => {
    const s = state.get(signal) ?? { hits: 0, alertedAt: null };
    state.set(signal, s);
    deps.metrics?.alerting.set({ signal }, over ? 1 : 0);
    if (!over) {
      if (s.alertedAt !== null) deps.log.info({ ...fields, recovered: signal }, `service recovered: ${signal}`);
      s.hits = 0;
      s.alertedAt = null;
      return;
    }
    if (++s.hits < 2 || (s.alertedAt !== null && now() - s.alertedAt < REMIND_MS)) return;
    s.alertedAt = now();
    deps.log.error({ ...fields, alert: signal }, `service alert: ${means}`);
  };
  return {
    async check(): Promise<void> {
      let signals: Map<string, number>;
      try {
        signals = await readSignals(deps.db);
      } catch (err) {
        judge("database", true, { err }, "the database does not answer the service monitor");
        return;
      }
      judge("database", false, {}, "");
      for (const [signal, value] of signals) {
        const limit = LIMITS[signal];
        if (!limit) continue;
        deps.metrics?.signal.set({ signal }, value);
        judge(signal, value > limit.above, { value: Math.round(value), limit: limit.above }, limit.means);
      }
    },
  };
}
