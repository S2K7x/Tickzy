import { useEffect, useState } from "react";
import { slaUrgency } from "@tickzy/shared/sla";
import { SLA_METRIC_LABEL, type Issue, type IssueSla } from "../lib/issues.ts";

/**
 * SLA Timer pill and the details-pane SLA list (ux-spec §2.4 / S2, T-402b). Colour is never the only signal: every pill
 * says what is due and when. Deadlines come from the server, which counts business hours (ADR-045/046); the browser only
 * shows the wall-clock time left until them.
 */

/** Re-render every minute so "due in" stays current between list refreshes. */
function useNow(stepMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), stepMs);
    return () => clearInterval(t);
  }, [stepMs]);
  return now;
}

/** "45m", "3h 20m", "2d 4h" — time until (or since) a deadline. */
export function formatLeft(ms: number): string {
  const m = Math.max(1, Math.round(Math.abs(ms) / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  return h % 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${Math.floor(h / 24)}d`;
}
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const metric = (t: Pick<IssueSla, "metric">) => SLA_METRIC_LABEL[t.metric] ?? t.metric;

const TONE = { breached: "border-danger/50 bg-danger-soft text-danger", at_risk: "border-warn/50 bg-warn-soft text-warn", running: "border-line text-muted", paused: "border-line text-muted" };

/** The issue's most urgent SLA in one pill, or nothing when no timer runs and no breach is outstanding. */
export function SlaPill({ issue }: { issue: Pick<Issue, "sla" | "status" | "first_response_at"> }) {
  const now = useNow();
  const u = slaUrgency(issue.sla, { status: issue.status.category, firstResponseAt: issue.first_response_at }, now);
  if (!u) return null;
  const due = u.target.due_at ? Date.parse(u.target.due_at) - now : null;
  const text = u.level === "breached" ? `Breached · ${metric(u.target)}`
    : u.level === "paused" ? "SLA paused"
    : due !== null && due <= 0 ? `Overdue ${formatLeft(due)}` : `Due in ${formatLeft(due ?? 0)}`;
  const label = u.level === "breached" ? `SLA breached: ${metric(u.target)}`
    : u.level === "paused" ? `SLA ${metric(u.target)} paused`
    : `SLA ${metric(u.target)} ${due !== null && due <= 0 ? `overdue by ${formatLeft(due)}` : `due in ${formatLeft(due ?? 0)}`}${u.level === "at_risk" ? ", at risk" : ""}`;
  return (
    <span title={label} aria-label={label} className={`inline-flex shrink-0 items-center rounded-md border px-1.5 py-px text-[11px] font-semibold tabular-nums ${TONE[u.level]}`}>
      {text}
    </span>
  );
}

const STATE_TEXT: Record<IssueSla["state"], string> = { running: "Running", paused: "Paused", achieved: "Met", breached: "Breached", canceled: "Not tracked" };
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** Every SLA timer of the issue (details pane). Shows nothing to invent when no policy applies. */
export function SlaTimers({ issue }: { issue: Pick<Issue, "sla"> }) {
  const now = useNow();
  if (!issue.sla.length) return null;
  return (
    <section aria-label="SLA" className="flex flex-col gap-1.5 rounded-xl border border-line p-3">
      <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted">SLA</span>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {issue.sla.map((t) => {
          const left = t.due_at ? Date.parse(t.due_at) - now : null;
          const tone = t.state === "breached" ? "text-danger" : t.state === "running" && (t.warned || (left !== null && left <= 0)) ? "text-warn" : t.state === "achieved" ? "text-success" : "text-muted";
          const detail = t.state === "running" && t.due_at ? `${left! <= 0 ? `overdue ${formatLeft(left!)}` : `due in ${formatLeft(left!)}`} · ${when(t.due_at)}`
            : t.state === "paused" ? `${formatLeft(Math.max(0, t.target_minutes * 60_000 - t.consumed_ms))} left when it resumes`
            : (t.state === "achieved" || t.state === "breached") && t.finished_at ? when(t.finished_at) : "";
          return (
            <li key={t.metric} className="flex flex-col text-[13px]">
              <span className="flex items-center justify-between gap-2">
                <span className="font-medium">{capital(metric(t))}</span>
                <span className={`text-[12px] font-semibold ${tone}`}>{STATE_TEXT[t.state]}{t.state === "running" && t.warned ? " · at risk" : ""}</span>
              </span>
              {detail && <span className="text-[12px] tabular-nums text-muted">{detail}</span>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
