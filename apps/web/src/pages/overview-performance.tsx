import { useId, useState, type ReactNode } from "react";
import { errorMessage } from "../lib/api.ts";
import { formatDuration, relativeTime } from "../lib/issues.ts";
import {
  CHANNEL_COLOR, CHANNEL_ORDER, channelName, formatRate, overviewCsv, RANGES, shortDay, useAnalyticsOverview, volumeBuckets,
  type AnalyticsOverview, type Channel, type RangeDays,
} from "../lib/analytics.ts";
import { CheckCircleIcon, FileIcon, SparkIcon, ZapIcon } from "../components/icons.tsx";
import { btn, card, segmented } from "../components/ui.ts";
import { AttentionSection } from "./overview-attention.tsx";

/**
 * Overview › Performance (ux-spec S1, FR-10.1, T-406): range + channel filter + export, four KPI cards with a
 * delta vs the previous period, volume by channel and first response by day. Every number comes from
 * `GET /v1/analytics/overview`; each card shows its definition (docs/blueprint/metrics-definitions.md). The attention
 * lists below (T-406b) follow the same range and channel.
 */
export function PerformanceSection({ ws }: { ws: string | null }) {
  const [days, setDays] = useState<RangeDays>(30);
  const [channel, setChannel] = useState<Channel | "">("");
  const q = useAnalyticsOverview(ws, days, channel);
  const channelId = useId();
  const o = q.data;

  function exportCsv() {
    if (!o) return;
    const url = URL.createObjectURL(new Blob([overviewCsv(o)], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `tickzy-overview-${o.range.from}-to-${o.range.to}${o.channels ? `-${o.channels.join("-")}` : ""}.csv`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  return (
    <section aria-labelledby="performance-title" className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
        <div>
          <h2 id="performance-title" className="m-0 text-[22px] font-medium tracking-tight">Performance</h2>
          <p className="m-0 mt-0.5 text-[13px] text-muted">
            {o ? <>{shortDay(o.range.from)} – {shortDay(o.range.to)} (UTC) · compared with the {o.range.days} days before · <Freshness o={o} /></> : " "}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Date range" className={segmented.bar}>
            {RANGES.map((d) => (
              <button key={d} type="button" aria-pressed={d === days} onClick={() => setDays(d)} className={`${segmented.item} ${d === days ? segmented.active : ""}`}>
                {d} days
              </button>
            ))}
          </div>
          <span className="flex items-center gap-2 text-[13px] text-muted">
            <label htmlFor={channelId}>Channel</label>
            <select id={channelId} value={channel} onChange={(e) => setChannel(e.target.value as Channel | "")}
              className={`${btn.secondary} ${btn.md} appearance-none px-3 text-fg`}>
              <option value="">All channels</option>
              {CHANNEL_ORDER.map((c) => <option key={c} value={c}>{channelName(c)}</option>)}
            </select>
          </span>
          <button type="button" onClick={exportCsv} disabled={!o} className={`${btn.secondary} ${btn.md}`}>Export CSV</button>
        </div>
      </div>

      {q.isError && <p role="alert" className={`${card} m-0 p-5 text-[13px] text-danger`}>Couldn't load performance numbers: {errorMessage(q.error)}</p>}
      {!o && !q.isError && <div className={`${card} h-[154px] animate-pulse`}><span className="sr-only" role="status">Loading performance numbers…</span></div>}
      {o && (
        <>
          <div role="region" aria-label="Performance numbers" className={`${card} grid grid-cols-2 lg:grid-cols-4 lg:divide-x lg:divide-line max-lg:[&>*:nth-child(-n+2)]:border-b max-lg:[&>*]:border-line max-lg:[&>*:nth-child(odd)]:border-r`}>
            <Card icon={<FileIcon size={16} />} label="Open issues" value={o.open_issues} caption="right now"
              definition="Issues in triage, waiting on us, waiting on the customer or blocked — right now, whatever the range. No previous-period comparison yet." />
            <Card icon={<ZapIcon size={16} />} label="Median first response" value={formatDuration(o.current.median_first_response_seconds)}
              caption={<DurationDelta now={o.current.median_first_response_seconds} before={o.previous.median_first_response_seconds} />}
              detail={o.current.first_responses ? `90th percentile ${formatDuration(o.current.p90_first_response_seconds)} · ${o.current.first_responses} answered` : "No first responses in this range"}
              definition="For each issue whose first public team reply was sent in the range: time from the issue's creation to that reply, in calendar time. Internal notes are not responses; unanswered issues are not counted." />
            <Card icon={<CheckCircleIcon size={16} />} label="SLA compliance" value={formatRate(o.current.sla.rate)}
              caption={<RateDelta now={o.current.sla.rate} before={o.previous.sla.rate} />}
              detail={o.current.sla.met + o.current.sla.missed ? `${o.current.sla.met} met · ${o.current.sla.missed} missed` : "No SLA timer finished in this range"}
              definition="Of the SLA timers (first response, next response, follow-up, resolution) that finished in the range: met ÷ (met + missed). Canceled, running and paused timers are not counted." />
            <Card icon={<SparkIcon size={16} />} label="AI resolution rate" value={o.ai_resolution_rate === null ? "—" : formatRate(o.ai_resolution_rate)}
              caption={o.ai_resolution_rate === null ? "Not available yet" : ""}
              detail={o.ai_resolution_rate === null ? "Measured once the AI agent arrives" : undefined}
              definition="Issues resolved by the AI with no human reply and not reopened within 7 days, ÷ all resolved issues in the range. Not measured until the AI agent exists." />
          </div>
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            <VolumeChart o={o} />
            <FirstResponseChart o={o} />
          </div>
        </>
      )}
      <AttentionSection ws={ws} days={days} channel={channel} />
    </section>
  );
}

function Freshness({ o }: { o: AnalyticsOverview }) {
  if (o.freshness.pending_days > 0) return <span>Recalculating {o.freshness.pending_days === 1 ? "1 day" : `${o.freshness.pending_days} days`} — numbers may lag by up to a minute</span>;
  if (!o.freshness.computed_at) return <span>Not calculated yet</span>;
  return <span>Updated {relativeTime(o.freshness.computed_at)}</span>;
}

function Card({ icon, label, value, caption, detail, definition }: { icon: ReactNode; label: string; value: ReactNode; caption: ReactNode; detail?: string | undefined; definition: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-2 p-4 sm:p-5">
      <span className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2 text-[13px] text-muted sm:text-[14px]">{icon}{label}</span>
        <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}
          className="inline-flex h-7 min-w-7 items-center justify-center rounded-md px-1.5 text-[12px] font-semibold text-muted hover:bg-surface-2 hover:text-fg">
          <span aria-hidden="true">ⓘ</span><span className="sr-only">How {label.toLowerCase()} is measured</span>
        </button>
      </span>
      <span className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <span className="text-[28px] font-medium leading-none tracking-tight tabular-nums sm:text-[34px]">{value}</span>
        <span className="text-[12px] text-muted sm:text-[13px]">{caption}</span>
      </span>
      {detail && <span className="text-[12px] text-muted">{detail}</span>}
      <p id={id} hidden={!open} className="m-0 rounded-lg bg-surface-2 p-2.5 text-[12px] leading-snug text-fg">{definition}</p>
    </div>
  );
}

/** Lower is better for durations; percent change vs the previous period. */
function DurationDelta({ now, before }: { now: number | null; before: number | null }) {
  if (now === null || before === null) return <span>no comparison</span>;
  if (now === before) return <span>no change</span>;
  const better = now < before;
  const pct = before === 0 ? null : Math.round((Math.abs(now - before) / before) * 100);
  return <span><span className={`font-semibold ${better ? "text-success" : "text-danger"}`}>{now > before ? "↑" : "↓"} {pct === null ? formatDuration(Math.abs(now - before)) : `${pct}%`}</span> vs previous</span>;
}

/** Higher is better for compliance; change in percentage points. */
function RateDelta({ now, before }: { now: number | null; before: number | null }) {
  if (now === null || before === null) return <span>no comparison</span>;
  const pts = Math.round((now - before) * 1000) / 10;
  if (pts === 0) return <span>no change</span>;
  return <span><span className={`font-semibold ${pts > 0 ? "text-success" : "text-danger"}`}>{pts > 0 ? "↑" : "↓"} {Math.abs(pts)} pts</span> vs previous</span>;
}

const W = 600;
const H = 160;

function ChartCard({ title, summary, legend, children, table }: { title: string; summary: ReactNode; legend?: ReactNode; children: ReactNode; table: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={`${card} relative flex min-w-0 flex-col gap-3 p-5`}>
      <div>
        <h3 id={id} className="m-0 text-[16px] font-medium">{title}</h3>
        <p className="m-0 mt-0.5 text-[13px] text-muted">{summary}</p>
      </div>
      {legend}
      {children}
      {/* The numbers behind the chart, for screen readers (colour and shape are never the only signal). */}
      <div className="sr-only">{table}</div>
    </section>
  );
}

function VolumeChart({ o }: { o: AnalyticsOverview }) {
  const buckets = volumeBuckets(o.series);
  const max = Math.max(1, ...buckets.map((b) => b.total));
  const step = W / buckets.length;
  const bw = Math.max(2, Math.min(28, step * 0.62));
  const shown = CHANNEL_ORDER.filter((c) => o.by_channel.some((b) => b.channel === c && b.created > 0));
  const weekly = o.series.length > 31;
  return (
    <ChartCard title="Volume by channel"
      summary={<>{o.current.created} created · {o.current.resolved} resolved · median resolution {formatDuration(o.current.median_resolution_seconds)}{weekly ? " · weekly" : " · daily"}</>}
      legend={shown.length > 0 && (
        <ul aria-label="Channels" className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-[12px] text-muted">
          {shown.map((c) => (
            <li key={c} className="flex items-center gap-1.5">
              <span aria-hidden="true" className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: CHANNEL_COLOR[c] }} />
              {channelName(c)} <span className="font-semibold text-fg tabular-nums">{o.by_channel.find((b) => b.channel === c)!.created}</span>
            </li>
          ))}
        </ul>
      )}
      table={
        <table>
          <caption>Issues created per {weekly ? "week" : "day"} by channel</caption>
          <thead><tr><th scope="col">{weekly ? "Week" : "Day"}</th><th scope="col">Total</th>{shown.map((c) => <th key={c} scope="col">{channelName(c)}</th>)}</tr></thead>
          <tbody>{buckets.map((b) => <tr key={b.from}><th scope="row">{b.label}</th><td>{b.total}</td>{shown.map((c) => <td key={c}>{b.by[c] ?? 0}</td>)}</tr>)}</tbody>
        </table>
      }>
      {o.current.created === 0 ? <Empty text="No issues created in this range." /> : (
        <svg aria-hidden="true" viewBox={`0 0 ${W} ${H + 18}`} className="h-[178px] w-full" preserveAspectRatio="none" data-chart="volume">
          <line x1={0} x2={W} y1={H} y2={H} stroke="var(--border)" strokeWidth={1} />
          {buckets.map((b, i) => {
            const x = i * step + (step - bw) / 2;
            let y = H;
            return (
              <g key={b.from}>
                {b.total === 0 && <rect x={x} y={H - 2} width={bw} height={2} fill="var(--chart-empty)" />}
                {CHANNEL_ORDER.map((c) => {
                  const n = b.by[c] ?? 0;
                  if (!n) return null;
                  const h = (n / max) * (H - 6);
                  y -= h;
                  return <rect key={c} x={x} y={y} width={bw} height={h} fill={CHANNEL_COLOR[c]} data-channel={c} />;
                })}
              </g>
            );
          })}
        </svg>
      )}
      <AxisLabels from={o.range.from} to={o.range.to} />
    </ChartCard>
  );
}

function FirstResponseChart({ o }: { o: AnalyticsOverview }) {
  const values = o.series.map((d) => d.median_first_response_seconds);
  const max = Math.max(1, ...values.map((v) => v ?? 0));
  const step = W / values.length;
  const bw = Math.max(2, Math.min(20, step * 0.55));
  const measured = values.filter((v) => v !== null).length;
  return (
    <ChartCard title="First response by day"
      summary={<>Median per day · {measured ? `${measured} of ${values.length} days with a first response` : "no first responses yet"} · longest day {formatDuration(measured ? max : null)}</>}
      table={
        <table>
          <caption>Median first response per day</caption>
          <thead><tr><th scope="col">Day</th><th scope="col">Median first response</th><th scope="col">First responses</th></tr></thead>
          <tbody>{o.series.map((d) => <tr key={d.day}><th scope="row">{shortDay(d.day)}</th><td>{formatDuration(d.median_first_response_seconds)}</td><td>{d.first_responses}</td></tr>)}</tbody>
        </table>
      }>
      {measured === 0 ? <Empty text="No first responses in this range." /> : (
        <svg aria-hidden="true" viewBox={`0 0 ${W} ${H + 18}`} className="h-[178px] w-full" preserveAspectRatio="none" data-chart="first-response">
          <line x1={0} x2={W} y1={H} y2={H} stroke="var(--border)" strokeWidth={1} />
          {values.map((v, i) => {
            const x = i * step + (step - bw) / 2;
            if (v === null) return <rect key={i} x={x} y={H - 2} width={bw} height={2} fill="var(--chart-empty)" />;
            const h = Math.max(3, (v / max) * (H - 6));
            return <rect key={i} x={x} y={H - h} width={bw} height={h} rx={1.5} fill="var(--chart-5)" />;
          })}
        </svg>
      )}
      <AxisLabels from={o.range.from} to={o.range.to} />
    </ChartCard>
  );
}

function AxisLabels({ from, to }: { from: string; to: string }) {
  return <div aria-hidden="true" className="-mt-2 flex justify-between text-[11px] text-muted"><span>{shortDay(from)}</span><span>{shortDay(to)}</span></div>;
}

function Empty({ text }: { text: string }) {
  return <p className="m-0 flex h-[178px] items-center justify-center rounded-xl border border-dashed border-line text-[13px] text-muted">{text}</p>;
}
