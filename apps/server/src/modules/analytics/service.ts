import { sql, type SQL } from "drizzle-orm";
import { AppError } from "@tickzy/shared";
import { SLA_METRICS, type SlaMetric } from "@tickzy/shared/sla";
import { withWorkspace, type ChannelKind, type Db, type Tx } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";

/** Longest range one overview request may cover, in days. */
export const MAX_RANGE_DAYS = 366;
/** Default range: the last 30 UTC days including today. */
export const DEFAULT_RANGE_DAYS = 30;

const DAY_MS = 86_400_000;
const OPEN = sql`status_category IN ('triage', 'waiting_on_us', 'waiting_on_customer', 'blocked')`;

export interface Compliance { met: number; missed: number; rate: number | null }
export interface Totals {
  created: number; resolved: number; first_responses: number;
  median_first_response_seconds: number | null; p90_first_response_seconds: number | null;
  median_resolution_seconds: number | null;
  sla: Compliance & { by_metric: Record<SlaMetric, Compliance> };
}
export interface Overview {
  range: { from: string; to: string; days: number };
  previous_range: { from: string; to: string };
  channels: ChannelKind[] | null;
  open_issues: number;
  current: Totals;
  previous: Totals;
  by_channel: { channel: ChannelKind; created: number; resolved: number }[];
  series: { day: string; created: number; created_by_channel: Partial<Record<ChannelKind, number>>; resolved: number; first_responses: number; median_first_response_seconds: number | null }[];
  ai_resolution_rate: null;
  freshness: { pending_days: number; computed_at: string | null };
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (d: string) => Date.parse(`${d}T00:00:00Z`);

/** Resolves and checks the requested range (UTC days, both ends included). */
export function resolveRange(input: { from?: string | undefined; to?: string | undefined }, now: Date = new Date()): { from: string; to: string; days: number; prevFrom: string; prevTo: string } {
  const to = input.to ?? isoDay(now.getTime());
  const from = input.from ?? isoDay(dayMs(to) - (DEFAULT_RANGE_DAYS - 1) * DAY_MS);
  const days = Math.round((dayMs(to) - dayMs(from)) / DAY_MS) + 1;
  if (days < 1) throw new AppError("validation_failed", "`from` must not be after `to`", [{ path: "from", issue: "after to" }]);
  if (days > MAX_RANGE_DAYS) throw new AppError("validation_failed", `A range covers at most ${MAX_RANGE_DAYS} days`, [{ path: "from", issue: "range too long" }]);
  return { from, to, days, prevFrom: isoDay(dayMs(from) - days * DAY_MS), prevTo: isoDay(dayMs(from) - DAY_MS) };
}

const rate = (met: number, missed: number): Compliance => ({ met, missed, rate: met + missed === 0 ? null : met / (met + missed) });
const num = (v: unknown) => Number(v ?? 0);
const secOrNull = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v)));

function channelCond(channels: ChannelKind[] | null, column: SQL = sql`channel`): SQL {
  return channels ? sql`AND ${column} IN (${sql.join(channels.map((c) => sql`${c}`), sql`, `)})` : sql``;
}

async function totals(tx: Tx, ws: string, from: string, to: string, channels: ChannelKind[] | null): Promise<Totals> {
  const where = sql`workspace_id = ${ws} AND day BETWEEN ${from}::date AND ${to}::date ${channelCond(channels)}`;
  const [s] = (await tx.execute(sql`SELECT
      sum(created) AS created, sum(resolved) AS resolved, sum(first_responses) AS first_responses,
      sum(sla_first_response_met) AS frm, sum(sla_first_response_missed) AS frx,
      sum(sla_next_response_met) AS nrm, sum(sla_next_response_missed) AS nrx,
      sum(sla_follow_up_met) AS fum, sum(sla_follow_up_missed) AS fux,
      sum(sla_resolution_met) AS rsm, sum(sla_resolution_missed) AS rsx
    FROM metrics_daily WHERE ${where}`)).rows as Record<string, unknown>[];
  const [f] = (await tx.execute(sql`SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY v) AS p50, percentile_cont(0.9) WITHIN GROUP (ORDER BY v) AS p90
    FROM metrics_daily m, unnest(m.first_response_seconds) AS v WHERE ${where}`)).rows as Record<string, unknown>[];
  const [r] = (await tx.execute(sql`SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY v) AS p50
    FROM metrics_daily m, unnest(m.resolution_seconds) AS v WHERE ${where}`)).rows as Record<string, unknown>[];
  const by: Record<SlaMetric, Compliance> = {
    first_response: rate(num(s!.frm), num(s!.frx)),
    next_response: rate(num(s!.nrm), num(s!.nrx)),
    follow_up: rate(num(s!.fum), num(s!.fux)),
    resolution: rate(num(s!.rsm), num(s!.rsx)),
  };
  const met = SLA_METRICS.reduce((a, m) => a + by[m].met, 0);
  const missed = SLA_METRICS.reduce((a, m) => a + by[m].missed, 0);
  return {
    created: num(s!.created), resolved: num(s!.resolved), first_responses: num(s!.first_responses),
    median_first_response_seconds: secOrNull(f!.p50), p90_first_response_seconds: secOrNull(f!.p90),
    median_resolution_seconds: secOrNull(r!.p50),
    sla: { ...rate(met, missed), by_metric: by },
  };
}

/** Analytics overview (T-405, FR-10.1, ADR-052): read from the `metrics_daily` rollups only, plus the live open count. */
export function createAnalyticsService(db: Db, opts: { now?: () => Date } = {}) {
  return {
    async overview(ctx: MemberContext, input: { from?: string | undefined; to?: string | undefined; channel?: ChannelKind[] | undefined }): Promise<Overview> {
      const range = resolveRange(input, opts.now?.() ?? new Date());
      const channels = input.channel?.length ? [...new Set(input.channel)] : null;
      return withWorkspace(db, ctx, async (tx) => {
        const ws = ctx.workspaceId;
        const [open] = (await tx.execute(sql`SELECT count(*)::int AS n FROM issues WHERE workspace_id = ${ws} AND ${OPEN} ${channelCond(channels, sql`channel_kind`)}`)).rows as { n: number }[];
        const current = await totals(tx, ws, range.from, range.to, channels);
        const previous = await totals(tx, ws, range.prevFrom, range.prevTo, channels);
        const byChannel = (await tx.execute(sql`SELECT channel, sum(created)::int AS created, sum(resolved)::int AS resolved FROM metrics_daily
          WHERE workspace_id = ${ws} AND day BETWEEN ${range.from}::date AND ${range.to}::date ${channelCond(channels)}
          GROUP BY channel ORDER BY sum(created) DESC, channel`)).rows as { channel: ChannelKind; created: number; resolved: number }[];
        const series = (await tx.execute(sql`
          WITH days AS (SELECT d::date AS day FROM generate_series(${range.from}::date, ${range.to}::date, interval '1 day') AS d),
          m AS (SELECT * FROM metrics_daily WHERE workspace_id = ${ws} AND day BETWEEN ${range.from}::date AND ${range.to}::date ${channelCond(channels)})
          SELECT to_char(days.day, 'YYYY-MM-DD') AS day,
            coalesce((SELECT sum(created) FROM m WHERE m.day = days.day), 0)::int AS created,
            coalesce((SELECT jsonb_object_agg(channel, created) FROM m WHERE m.day = days.day AND created > 0), '{}'::jsonb) AS created_by_channel,
            coalesce((SELECT sum(resolved) FROM m WHERE m.day = days.day), 0)::int AS resolved,
            coalesce((SELECT sum(first_responses) FROM m WHERE m.day = days.day), 0)::int AS first_responses,
            (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY v) FROM m, unnest(m.first_response_seconds) AS v WHERE m.day = days.day) AS median_frt
          FROM days ORDER BY days.day`)).rows as { day: string; created: number; created_by_channel: Partial<Record<ChannelKind, number>>; resolved: number; first_responses: number; median_frt: unknown }[];
        const [fresh] = (await tx.execute(sql`SELECT
            (SELECT count(DISTINCT day)::int FROM metrics_dirty WHERE workspace_id = ${ws} AND day BETWEEN ${range.prevFrom}::date AND ${range.to}::date) AS pending,
            (SELECT max(computed_at) FROM metrics_daily WHERE workspace_id = ${ws}) AS computed_at`)).rows as { pending: number; computed_at: Date | string | null }[];
        return {
          range: { from: range.from, to: range.to, days: range.days },
          previous_range: { from: range.prevFrom, to: range.prevTo },
          channels,
          open_issues: num(open!.n),
          current, previous,
          by_channel: byChannel.map((c) => ({ channel: c.channel, created: num(c.created), resolved: num(c.resolved) })),
          series: series.map((d) => ({ day: d.day, created: num(d.created), created_by_channel: d.created_by_channel, resolved: num(d.resolved), first_responses: num(d.first_responses), median_first_response_seconds: secOrNull(d.median_frt) })),
          ai_resolution_rate: null,
          freshness: { pending_days: num(fresh!.pending), computed_at: fresh!.computed_at ? new Date(fresh!.computed_at).toISOString() : null },
        };
      });
    },
  };
}
