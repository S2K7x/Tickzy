import { useId, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { api, errorMessage } from "../lib/api.ts";
import { issuesKey, listQuery, type Issue } from "../lib/issues.ts";
import { pollUnlessLive } from "../lib/realtime.ts";
import { countDelta, signalText, useAnalyticsAttention, type AnalyticsAttention, type Channel, type RangeDays } from "../lib/analytics.ts";
import { ChannelBadge, PriorityDot } from "../components/issue-ui.tsx";
import { SlaPill } from "../components/sla-ui.tsx";
import { card } from "../components/ui.ts";

/**
 * Overview attention lists (ux-spec S1, T-406b, ADR-053): SLA at risk (the inbox's Breaching view, live), Accounts
 * needing attention and Top product areas (`GET /v1/analytics/attention`, same range and channel as Performance).
 * Definitions: docs/blueprint/metrics-definitions.md.
 */
export const SLA_AT_RISK_LIMIT = 10;

export function AttentionSection({ ws, days, channel }: { ws: string | null; days: RangeDays; channel: Channel | "" }) {
  const q = useAnalyticsAttention(ws, days, channel);
  return (
    <div className="flex flex-col gap-4">
      <SlaAtRisk ws={ws} channel={channel} />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <AccountsNeedingAttention q={q} />
        <TopProductAreas q={q} />
      </div>
    </div>
  );
}

function Panel({ title, summary, definition, action, children }: { title: string; summary: ReactNode; definition: string; action?: ReactNode; children: ReactNode }) {
  const id = useId();
  const defId = useId();
  const [open, setOpen] = useState(false);
  return (
    <section aria-labelledby={id} className={`${card} flex min-w-0 flex-col gap-3 p-5`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 id={id} className="m-0 text-[16px] font-medium">{title}</h3>
          <p className="m-0 mt-0.5 text-[13px] text-muted">{summary}</p>
        </div>
        <span className="flex shrink-0 items-center gap-1">
          {action}
          <button type="button" aria-expanded={open} aria-controls={defId} onClick={() => setOpen(!open)}
            className="inline-flex h-7 min-w-7 items-center justify-center rounded-md px-1.5 text-[12px] font-semibold text-muted hover:bg-surface-2 hover:text-fg">
            <span aria-hidden="true">ⓘ</span><span className="sr-only">How “{title}” is chosen</span>
          </button>
        </span>
      </div>
      <p id={defId} hidden={!open} className="m-0 rounded-lg bg-surface-2 p-2.5 text-[12px] leading-snug text-fg">{definition}</p>
      {children}
    </section>
  );
}

function Empty({ text }: { text: string }) {
  return <p className="m-0 rounded-xl border border-dashed border-line px-4 py-8 text-center text-[13px] text-muted">{text}</p>;
}
function Loading({ what }: { what: string }) {
  return <div className="h-[120px] animate-pulse rounded-xl bg-surface-2"><span className="sr-only" role="status">Loading {what}…</span></div>;
}

/** The inbox's Breaching view, earliest deadline first — live, so it ignores the date range (the channel filter applies). */
function SlaAtRisk({ ws, channel }: { ws: string | null; channel: Channel | "" }) {
  const query = listQuery("breaching", "sla", { channel: channel || undefined });
  const q = useQuery({
    queryKey: [...issuesKey(ws), "list", query, "overview"],
    queryFn: () => api<{ data: Issue[]; next_cursor: string | null }>(`/v1/issues?${query}&limit=${SLA_AT_RISK_LIMIT}`, { workspaceId: ws }),
    enabled: !!ws,
    refetchInterval: pollUnlessLive(30_000),
  });
  const rows = q.data?.data ?? [];
  return (
    <Panel title="SLA at risk"
      summary={q.data ? <>Right now{channel ? "" : ", all channels"} · {rows.length === 0 ? "nothing at risk" : q.data.next_cursor ? `the first ${rows.length}, earliest deadline first` : `${rows.length} ${rows.length === 1 ? "issue" : "issues"}, earliest deadline first`}</> : " "}
      definition="Open issues whose SLA timer has passed its warning point or its deadline, or has breached and is still owed (first response not given yet, next response while waiting on us, follow-up while blocked, resolution while open). The same list as the inbox's Breaching view; it does not depend on the date range."
      action={<Link to="/inbox" search={{ view: "breaching", sort: "sla", ...(channel ? { channel } : {}) } as never} className="rounded-md px-2 py-1 text-[13px] font-medium text-accent-fg no-underline hover:bg-surface-2">View all</Link>}>
      {q.isError && <p role="alert" className="m-0 text-[13px] text-danger">Couldn't load issues at risk: {errorMessage(q.error)}</p>}
      {q.isPending && ws && <Loading what="issues at risk" />}
      {q.data && rows.length === 0 && <Empty text="No SLA timer is at risk or breached right now." />}
      {rows.length > 0 && (
        <table className="w-full table-fixed border-collapse text-left text-[13px]">
          <thead className="text-[12px] text-muted">
            <tr className="border-b border-line">
              <th scope="col" className="py-2 pr-3 font-medium">Issue</th>
              <th scope="col" className="hidden w-[22%] py-2 pr-3 font-medium md:table-cell">Account</th>
              <th scope="col" className="w-[132px] py-2 pr-3 font-medium">SLA</th>
              <th scope="col" className="hidden w-[18%] py-2 font-medium lg:table-cell">Assignee</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((i) => (
              <tr key={i.id} className="border-b border-line last:border-0">
                <td className="py-2.5 pr-3 align-top">
                  <Link to="/inbox" search={{ issue: i.key } as never} className="flex min-w-0 items-start gap-2 text-fg no-underline hover:underline">
                    <PriorityDot priority={i.priority} />
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{i.title}</span>
                      <span className="flex items-center gap-1.5 text-[12px] text-muted"><span className="tabular-nums">{i.key}</span><ChannelBadge channel={i.channel} />
                        {i.account && <span className="truncate md:hidden">· {i.account.name}</span>}</span>
                    </span>
                  </Link>
                </td>
                <td className="hidden truncate py-2.5 pr-3 align-top md:table-cell">{i.account ? i.account.name : <span className="text-muted">No account</span>}</td>
                <td className="py-2.5 pr-3 align-top"><SlaPill issue={i} /></td>
                <td className="hidden truncate py-2.5 align-top lg:table-cell">{i.assignee ? (i.assignee.name || i.assignee.email) : <span className="text-muted">Unassigned</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}

type AttentionQuery = { data: AnalyticsAttention | undefined; isError: boolean; error: unknown; isPending: boolean };

function AccountsNeedingAttention({ q }: { q: AttentionQuery }) {
  const a = q.data?.accounts;
  return (
    <Panel title="Accounts needing attention"
      summary={a ? (a.total === 0 ? "None in this range" : a.total > a.data.length ? `${a.data.length} of ${a.total} accounts` : `${a.total} ${a.total === 1 ? "account" : "accounts"}`) : " "}
      definition="Accounts with an open issue whose SLA is at risk or breached, an urgent open issue, or a volume spike — at least 3 new issues in the range and at least twice as many as in the period before. Ranked by issues at risk, then urgent issues, then growth. Sentiment and renewal signals come later.">
      {q.isError && <p role="alert" className="m-0 text-[13px] text-danger">Couldn't load accounts: {errorMessage(q.error)}</p>}
      {q.isPending && <Loading what="accounts" />}
      {a && a.data.length === 0 && <Empty text="No account shows an SLA risk, an urgent issue or a spike in new issues." />}
      {a && a.data.length > 0 && (
        <ul className="m-0 flex list-none flex-col p-0">
          {a.data.map((r) => (
            <li key={r.id} className="flex flex-col gap-1.5 border-b border-line py-2.5 last:border-0 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
              <span className="min-w-0">
                <Link to="/accounts/$accountId" params={{ accountId: r.id }} className="font-medium text-fg no-underline hover:underline">{r.name}</Link>
                {r.tier && <span className="ml-2 rounded border border-line px-1.5 py-px text-[11px] text-muted">{r.tier}</span>}
                <span className="block text-[12px] text-muted">{r.open_issues === 1 ? "1 open issue" : `${r.open_issues} open issues`}</span>
              </span>
              <ul aria-label={`Signals for ${r.name}`} className="m-0 flex list-none flex-wrap gap-1.5 p-0 sm:justify-end">
                {r.signals.map((s) => (
                  <li key={s} className={`rounded-md border px-1.5 py-px text-[11px] font-semibold ${s === "sla_breach" ? "border-danger/50 bg-danger-soft text-danger" : s === "urgent_open" ? "border-warn/50 bg-warn-soft text-warn" : "border-line text-fg"}`}>
                    {signalText(r, s)}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function TopProductAreas({ q }: { q: AttentionQuery }) {
  const p = q.data?.product_areas;
  const max = Math.max(1, ...(p?.data.map((r) => r.created) ?? []));
  return (
    <Panel title="Top product areas"
      summary={p ? (p.created === 0 ? "No issues created in this range" : `${p.created - p.unset} of ${p.created} new issues have a product area`) : " "}
      definition="Product areas with the most issues created in the range (up to 8), compared with the period before, and how many of those issues are still open. Issues without a product area are counted separately.">
      {q.isError && <p role="alert" className="m-0 text-[13px] text-danger">Couldn't load product areas: {errorMessage(q.error)}</p>}
      {q.isPending && <Loading what="product areas" />}
      {p && p.data.length === 0 && <Empty text={p.created === 0 ? "Nothing to rank: no issues were created in this range." : "No issue in this range has a product area yet. Set one in an issue's details."} />}
      {p && p.data.length > 0 && (
        <table className="w-full border-collapse text-left text-[13px]">
          <thead className="text-[12px] text-muted">
            <tr className="border-b border-line">
              <th scope="col" className="py-2 pr-3 font-medium">Product area</th>
              <th scope="col" className="py-2 pr-3 text-right font-medium">New</th>
              <th scope="col" className="py-2 pr-3 text-right font-medium">vs before</th>
              <th scope="col" className="py-2 text-right font-medium">Still open</th>
            </tr>
          </thead>
          <tbody>
            {p.data.map((r) => {
              const d = countDelta(r.created, r.previous);
              return (
                <tr key={r.product_area} className="border-b border-line last:border-0">
                  <th scope="row" className="py-2 pr-3 text-left font-normal">
                    <span className="block truncate">{r.product_area}</span>
                    <span aria-hidden="true" className="mt-1 block h-1.5 rounded-full bg-[var(--chart-5)]" style={{ width: `${Math.max(4, (r.created / max) * 100)}%` }} />
                  </th>
                  <td className="py-2 pr-3 text-right align-top font-semibold tabular-nums">{r.created}</td>
                  <td className="py-2 pr-3 text-right align-top tabular-nums"><span className={d.up === null ? "text-muted" : d.up ? "text-danger" : "text-success"}>{d.text}</span><span className="sr-only"> (previous period {r.previous})</span></td>
                  <td className="py-2 text-right align-top tabular-nums">{r.open}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </Panel>
  );
}
