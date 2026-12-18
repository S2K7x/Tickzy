import { useQuery } from "@tanstack/react-query";
import { api } from "./api.ts";
import { CHANNEL_LABEL, type Issue } from "./issues.ts";

/** `GET /v1/analytics/overview` (T-405, ADR-052). Definitions: docs/blueprint/metrics-definitions.md. */
export type Channel = Issue["channel"];
export interface Compliance { met: number; missed: number; rate: number | null }
export interface Totals {
  created: number; resolved: number; first_responses: number;
  median_first_response_seconds: number | null; p90_first_response_seconds: number | null;
  median_resolution_seconds: number | null;
  sla: Compliance & { by_metric: Record<"first_response" | "next_response" | "follow_up" | "resolution", Compliance> };
}
export interface SeriesDay { day: string; created: number; created_by_channel: Partial<Record<Channel, number>>; resolved: number; first_responses: number; median_first_response_seconds: number | null }
export interface AnalyticsOverview {
  range: { from: string; to: string; days: number };
  previous_range: { from: string; to: string };
  channels: Channel[] | null;
  open_issues: number;
  current: Totals;
  previous: Totals;
  by_channel: { channel: Channel; created: number; resolved: number }[];
  series: SeriesDay[];
  ai_resolution_rate: number | null;
  freshness: { pending_days: number; computed_at: string | null };
}

export const RANGES = [7, 30, 90] as const;
export type RangeDays = (typeof RANGES)[number];

const DAY_MS = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The last `days` UTC days up to and including today (metrics count UTC days — metrics-definitions.md). */
export function rangeFor(days: number, now: Date = new Date()): { from: string; to: string } {
  const to = isoDay(now.getTime());
  return { from: isoDay(Date.parse(`${to}T00:00:00Z`) - (days - 1) * DAY_MS), to };
}

export function overviewPath(days: number, channel: Channel | "", now: Date = new Date()): string {
  const { from, to } = rangeFor(days, now);
  return `/v1/analytics/overview?from=${from}&to=${to}${channel ? `&channel=${channel}` : ""}`;
}

export function useAnalyticsOverview(ws: string | null, days: RangeDays, channel: Channel | "") {
  const path = overviewPath(days, channel);
  return useQuery({
    queryKey: ["analytics", ws, "overview", path],
    queryFn: () => api<AnalyticsOverview>(path, { workspaceId: ws }),
    enabled: !!ws,
    // Rollups are recomputed by the worker about once a minute; while days are pending, look again sooner.
    refetchInterval: (q) => ((q.state.data?.freshness.pending_days ?? 0) > 0 ? 20_000 : 60_000),
  });
}

/** Fixed colour per channel; colour is never the only signal (legend and data table carry the names). */
export const CHANNEL_COLOR: Record<Channel, string> = {
  slack: "var(--chart-2)", email: "var(--chart-5)", widget: "var(--chart-1)", api: "var(--chart-4)", ui: "var(--chart-3)",
};
export const CHANNEL_ORDER: Channel[] = ["slack", "email", "widget", "api", "ui"];

export interface Bucket { label: string; from: string; to: string; total: number; by: Partial<Record<Channel, number>> }

/** Daily buckets up to 31 days, weekly (7-day, from the range start) beyond — ux-spec S1 "stacked weekly bars". */
export function volumeBuckets(series: SeriesDay[]): Bucket[] {
  const size = series.length > 31 ? 7 : 1;
  const out: Bucket[] = [];
  for (let i = 0; i < series.length; i += size) {
    const days = series.slice(i, i + size);
    const by: Partial<Record<Channel, number>> = {};
    for (const d of days) for (const [c, n] of Object.entries(d.created_by_channel) as [Channel, number][]) by[c] = (by[c] ?? 0) + n;
    const first = days[0]!.day;
    const last = days[days.length - 1]!.day;
    out.push({ label: size === 1 ? shortDay(first) : `${shortDay(first)} – ${shortDay(last)}`, from: first, to: last, total: days.reduce((s, d) => s + d.created, 0), by });
  }
  return out;
}

/** "Dec 3" for a UTC day. */
export function shortDay(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

/** Percentage for a 0..1 rate, or "—" when there is nothing to measure (never 0). */
export function formatRate(rate: number | null): string {
  return rate === null ? "—" : `${Math.round(rate * 1000) / 10}%`;
}

const csvCell = (v: string | number | null) => {
  const s = v === null ? "" : String(v);
  // Quote everything textual; neutralise spreadsheet formulas (CSV injection) — values here are our own, but stay safe.
  return /^[=+\-@]/.test(s) ? `"'${s.replace(/"/g, '""')}"` : /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** The daily series as CSV (one row per UTC day, one column per channel) — the Overview "Export" button. */
export function overviewCsv(o: AnalyticsOverview): string {
  const channels = CHANNEL_ORDER.filter((c) => !o.channels || o.channels.includes(c));
  const header = ["day", "created", ...channels.map((c) => `created_${c}`), "resolved", "first_responses", "median_first_response_seconds"];
  const rows = o.series.map((d) => [d.day, d.created, ...channels.map((c) => d.created_by_channel[c] ?? 0), d.resolved, d.first_responses, d.median_first_response_seconds]);
  return [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

export const channelName = (c: Channel) => CHANNEL_LABEL[c];

/** `GET /v1/analytics/attention` (T-406b, ADR-053). Definitions: docs/blueprint/metrics-definitions.md. */
export type AccountSignal = "sla_breach" | "urgent_open" | "volume_spike";
export interface AttentionAccount {
  id: string; name: string; tier: string | null;
  open_issues: number; breaching: number; urgent_open: number; created: number; created_previous: number;
  signals: AccountSignal[];
}
export interface ProductAreaRow { product_area: string; created: number; previous: number; open: number }
export interface AnalyticsAttention {
  range: { from: string; to: string; days: number };
  previous_range: { from: string; to: string };
  channels: Channel[] | null;
  accounts: { total: number; data: AttentionAccount[] };
  product_areas: { created: number; unset: number; data: ProductAreaRow[] };
}

export function attentionPath(days: number, channel: Channel | "", now: Date = new Date()): string {
  const { from, to } = rangeFor(days, now);
  return `/v1/analytics/attention?from=${from}&to=${to}${channel ? `&channel=${channel}` : ""}`;
}

export function useAnalyticsAttention(ws: string | null, days: RangeDays, channel: Channel | "") {
  const path = attentionPath(days, channel);
  return useQuery({
    queryKey: ["analytics", ws, "attention", path],
    queryFn: () => api<AnalyticsAttention>(path, { workspaceId: ws }),
    enabled: !!ws,
    refetchInterval: 60_000,
  });
}

/** Plain words for each signal (colour is never the only signal). */
export function signalText(a: AttentionAccount, s: AccountSignal): string {
  if (s === "sla_breach") return a.breaching === 1 ? "1 issue with SLA at risk" : `${a.breaching} issues with SLA at risk`;
  if (s === "urgent_open") return a.urgent_open === 1 ? "1 urgent open issue" : `${a.urgent_open} urgent open issues`;
  return `${a.created} new issues vs ${a.created_previous} before`;
}

/** "↑ 3", "↓ 1", "no change" — new issues in a product area vs the previous period. */
export function countDelta(now: number, before: number): { text: string; up: boolean | null } {
  if (now === before) return { text: "no change", up: null };
  return { text: `${now > before ? "↑" : "↓"} ${Math.abs(now - before)}`, up: now > before };
}
