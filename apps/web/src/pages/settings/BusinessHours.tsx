import { useMemo, useState } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { WEEKDAYS, type Weekday } from "@tickzy/shared/sla";
import { api, errorMessage } from "../../lib/api.ts";
import { useCurrentWorkspace, useSession } from "../../lib/session.ts";
import {
  checkDraft, DEFAULT_HOURS, draftFrom, draftToBody, formatInZone, newDraft, previewSchedule, schedulesKey, timeZones, useSchedules,
  WEEKDAY_LABEL, weekSummary, type DraftOverride, type Hours, type Schedule, type ScheduleDraft,
} from "../../lib/business-hours.ts";
import { btn, card, input } from "../../components/ui.ts";

/** Route component: `?schedule=new|bsc_…` opens the editor (URLs are the source of truth for view state). */
export function BusinessHoursPage() {
  const search = useSearch({ strict: false }) as { schedule?: string };
  return <BusinessHours editing={search.schedule} />;
}

/**
 * Settings › Business hours (T-403a, FR-5.1, ux-spec S10: weekly grid, holidays, time zone, preview). Admins only.
 * SLA targets count time only while one of their schedules is open (ADR-045); editing hours moves the deadlines of
 * running timers that use the schedule, and time already counted stays counted (ADR-046).
 */
export function BusinessHours({ editing }: { editing?: string }) {
  const session = useSession();
  const { current } = useCurrentWorkspace(session.data);
  const wsId = current?.workspace_id ?? null;
  const isAdmin = current?.role === "admin";
  const q = useSchedules(wsId, isAdmin);

  if (current && !isAdmin) {
    return (
      <div className="flex flex-col gap-2">
        <h2 className="m-0 text-lg font-semibold">Business hours</h2>
        <p className="m-0 text-sm text-muted">Only admins can change business hours.</p>
      </div>
    );
  }
  if (editing) {
    if (q.isPending) return <p role="status" className="m-0 text-sm text-muted">Loading…</p>;
    if (q.isError) return <p role="alert" className="m-0 text-sm text-danger">{errorMessage(q.error)}</p>;
    const schedule = editing === "new" ? null : q.data.data.find((s) => s.id === editing);
    if (editing !== "new" && !schedule) {
      return (
        <div className="flex flex-col gap-2">
          <h2 className="m-0 text-lg font-semibold">Business hours</h2>
          <p role="alert" className="m-0 text-sm text-danger">This schedule doesn't exist or was archived.</p>
          <Link to="/settings/business-hours" className="text-sm font-semibold text-accent-fg underline underline-offset-2">Back to business hours</Link>
        </div>
      );
    }
    return <ScheduleEditor key={editing} wsId={wsId} schedule={schedule ?? null} />;
  }
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 className="m-0 text-lg font-semibold">Business hours</h2>
          <p className="m-0 text-sm text-muted">
            SLA targets count time only while one of their schedules is open. A target without a schedule counts around the clock. SLA policies choose the
            schedules each target uses.
          </p>
        </div>
        <Link to="/settings/business-hours" search={{ schedule: "new" }} className={`${btn.primary} ${btn.md} no-underline`}>New schedule</Link>
      </div>
      {q.isPending && <p role="status" className="m-0 text-sm text-muted">Loading…</p>}
      {q.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(q.error)}</p>}
      {q.data && q.data.data.length === 0 && (
        <section className={`${card} flex flex-col gap-2 p-5`}>
          <h3 className="m-0 text-[15px] font-semibold">No schedules yet</h3>
          <p className="m-0 text-sm text-muted">Until you add one, every SLA target counts calendar time, nights and weekends included.</p>
        </section>
      )}
      {q.data && q.data.data.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Schedules">
          {q.data.data.map((s) => <ScheduleRow key={s.id} wsId={wsId} schedule={s} />)}
        </ul>
      )}
    </div>
  );
}

function ScheduleRow({ wsId, schedule: s }: { wsId: string | null; schedule: Schedule }) {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const archive = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/business-schedules/${s.id}`, { method: "PATCH", workspaceId: wsId, body: { archived: true } });
      await qc.invalidateQueries({ queryKey: schedulesKey(wsId) });
    } catch (err) {
      setError(errorMessage(err));
      setConfirm(false);
    } finally {
      setBusy(false);
    }
  };
  const dated = s.overrides.length;
  return (
    <li className={`${card} flex flex-col gap-2 p-4`} aria-labelledby={`bsc-${s.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={`bsc-${s.id}`} className="m-0 min-w-0 flex-1 text-[15px] font-semibold [overflow-wrap:anywhere]">{s.name}</h3>
        <Link to="/settings/business-hours" search={{ schedule: s.id }} className={`${btn.secondary} ${btn.sm} no-underline`} aria-label={`Edit ${s.name}`}>Edit</Link>
        {confirm ? (
          <>
            <button type="button" className={`${btn.dangerSolid} ${btn.sm}`} disabled={busy} onClick={() => void archive()}>Archive schedule</button>
            <button type="button" className={`${btn.ghost} ${btn.sm}`} onClick={() => setConfirm(false)}>Cancel</button>
          </>
        ) : (
          <button type="button" className={`${btn.danger} ${btn.sm}`} aria-label={`Archive ${s.name}`} onClick={() => setConfirm(true)}>Archive</button>
        )}
      </div>
      <p className="m-0 text-[13px] text-muted">{s.timezone}</p>
      <p className="m-0 text-sm tabular-nums">{weekSummary(s.weekly)}</p>
      {dated > 0 && <p className="m-0 text-[13px] text-muted">{dated} holiday{dated === 1 ? "" : "s"} or special day{dated === 1 ? "" : "s"}</p>}
      {confirm && <p className="m-0 text-[13px] text-muted">Archived schedules can't be used by new SLA targets. A schedule that a policy still uses can't be archived.</p>}
      <div aria-live="polite" className="empty:hidden">{error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}</div>
    </li>
  );
}

// ── Editor ────────────────────────────────────────────────────────────────────────────────────────────────────────
const timeInput = `${input} !h-9 !w-[8.5rem] tabular-nums`;

function HoursEditor({ hours, onChange, label }: { hours: Hours[]; onChange: (h: Hours[]) => void; label: string }) {
  const set = (i: number, patch: Partial<Hours>) => onChange(hours.map((h, j) => (j === i ? { ...h, ...patch } : h)));
  return (
    <div className="flex flex-col gap-2">
      {hours.map((h, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          <input type="time" className={timeInput} aria-label={`${label} opens${hours.length > 1 ? ` (${i + 1})` : ""}`} value={h.start} onChange={(e) => set(i, { start: e.target.value })} />
          <span aria-hidden="true" className="text-muted">–</span>
          <input type="time" className={timeInput} aria-label={`${label} closes${hours.length > 1 ? ` (${i + 1})` : ""}`} value={h.end} onChange={(e) => set(i, { end: e.target.value })} />
          {hours.length > 1 && (
            <button type="button" className={`${btn.ghost} ${btn.sm}`} aria-label={`Remove ${label} hours ${i + 1}`} onClick={() => onChange(hours.filter((_, j) => j !== i))}>Remove</button>
          )}
        </div>
      ))}
      {hours.length < 8 && (
        <button type="button" className={`${btn.ghost} ${btn.sm} self-start !px-0`} aria-label={`Add hours on ${label}`}
          onClick={() => onChange([...hours, hours.length ? { start: hours[hours.length - 1]!.end, end: "00:00" } : { ...DEFAULT_HOURS }])}>
          + Add hours
        </button>
      )}
    </div>
  );
}

function ScheduleEditor({ wsId, schedule }: { wsId: string | null; schedule: Schedule | null }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const initial = useMemo(() => (schedule ? draftFrom(schedule) : newDraft()), [schedule]);
  const [draft, setDraft] = useState<ScheduleDraft>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showProblems, setShowProblems] = useState(false);
  const zones = useMemo(() => timeZones(draft.timezone), [draft.timezone]);
  const checked = checkDraft(draft);
  const changed = JSON.stringify(draftToBody(draft)) !== JSON.stringify(draftToBody(initial));
  const [now] = useState(() => Date.now());
  const preview = checked.definition ? previewSchedule(checked.definition, now) : null;

  const setDay = (day: Weekday, hours: Hours[]) => setDraft((d) => ({ ...d, weekly: { ...d.weekly, [day]: hours } }));
  const setOverride = (i: number, patch: Partial<DraftOverride>) => setDraft((d) => ({ ...d, overrides: d.overrides.map((o, j) => (j === i ? { ...o, ...patch } : o)) }));
  const back = () => void navigate({ to: "/settings/business-hours", search: {} });

  const save = async () => {
    setError(null);
    if (checked.problems.length) {
      setShowProblems(true);
      return;
    }
    setBusy(true);
    try {
      const body = draftToBody(draft);
      if (schedule) await api(`/v1/business-schedules/${schedule.id}`, { method: "PATCH", workspaceId: wsId, body });
      else await api("/v1/business-schedules", { method: "POST", workspaceId: wsId, body });
      await qc.invalidateQueries({ queryKey: schedulesKey(wsId) });
      // Running timers and SLA pills may have moved.
      await qc.invalidateQueries({ queryKey: ["issues", wsId] });
      back();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const title = schedule ? `Edit ${schedule.name}` : "New schedule";
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <Link to="/settings/business-hours" className="self-start text-[13px] font-medium text-muted no-underline hover:text-fg">← Business hours</Link>
        <h2 className="m-0 text-lg font-semibold [overflow-wrap:anywhere]">{title}</h2>
        {schedule && (
          <p className="m-0 text-sm text-muted">Saving new hours moves the deadlines of running SLA timers that use this schedule. Time already counted stays counted.</p>
        )}
      </div>
      <div className="flex flex-col gap-5 xl:flex-row xl:items-start">
        <div className={`${card} flex min-w-0 flex-1 flex-col`}>
          <section aria-labelledby="bsc-general" className="flex flex-col gap-3 p-5">
            <h3 id="bsc-general" className="m-0 text-[15px] font-semibold">Name and time zone</h3>
            <label className="flex flex-col gap-1 text-[13px] font-semibold">Name
              <input className={input} value={draft.name} maxLength={80} placeholder="Support hours" onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </label>
            <label className="flex flex-col gap-1 text-[13px] font-semibold">Time zone
              <select className={input} value={draft.timezone} onChange={(e) => setDraft({ ...draft, timezone: e.target.value })} aria-describedby="bsc-tz-help">
                {zones.map((z) => <option key={z} value={z}>{z.replace(/_/g, " ")}</option>)}
              </select>
              <span id="bsc-tz-help" className="font-normal text-muted">Hours and dates below are in this time zone. Daylight saving time is handled.</span>
            </label>
          </section>
          <section aria-labelledby="bsc-weekly" className="flex flex-col gap-3 border-t border-line p-5">
            <div className="flex flex-col gap-0.5">
              <h3 id="bsc-weekly" className="m-0 text-[15px] font-semibold">Weekly hours</h3>
              <p className="m-0 text-[13px] text-muted">A closing time of 00:00 means midnight at the end of the day. Hours past midnight belong to the next day.</p>
            </div>
            <ul className="m-0 flex list-none flex-col p-0">
              {WEEKDAYS.map((day) => {
                const hours = draft.weekly[day];
                const label = WEEKDAY_LABEL[day];
                return (
                  <li key={day} className="flex flex-wrap items-start gap-x-4 gap-y-2 border-b border-line py-3 last:border-b-0">
                    <label className="flex h-9 w-36 items-center gap-2 text-sm font-medium">
                      <input type="checkbox" className="h-4 w-4 accent-[var(--accent)]" checked={hours.length > 0}
                        onChange={(e) => setDay(day, e.target.checked ? [{ ...DEFAULT_HOURS }] : [])} />
                      {label}
                    </label>
                    {hours.length ? <HoursEditor label={label} hours={hours} onChange={(h) => setDay(day, h)} /> : <span className="flex h-9 items-center text-sm text-muted">Closed</span>}
                  </li>
                );
              })}
            </ul>
          </section>
          <section aria-labelledby="bsc-dates" className="flex flex-col gap-3 border-t border-line p-5">
            <div className="flex flex-col gap-0.5">
              <h3 id="bsc-dates" className="m-0 text-[15px] font-semibold">Holidays and special hours</h3>
              <p className="m-0 text-[13px] text-muted">On these dates the weekly hours don't apply: closed all day, or open only during the hours you set.</p>
            </div>
            {draft.overrides.length > 0 && (
              <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Dates">
                {draft.overrides.map((o, i) => {
                  const label = o.date || `date ${i + 1}`;
                  return (
                    <li key={i} className="flex flex-col gap-2 rounded-xl border border-line p-3">
                      <div className="flex flex-wrap items-end gap-2">
                        <label className="flex flex-col gap-1 text-[13px] font-semibold">Date
                          <input type="date" className={`${input} !h-9 !w-44`} value={o.date} onChange={(e) => setOverride(i, { date: e.target.value })} />
                        </label>
                        <label className="flex min-w-[10rem] flex-1 flex-col gap-1 text-[13px] font-semibold">Name (optional)
                          <input className={`${input} !h-9`} value={o.name} maxLength={100} placeholder="Christmas Day" onChange={(e) => setOverride(i, { name: e.target.value })} />
                        </label>
                        <button type="button" className={`${btn.ghost} ${btn.sm}`} aria-label={`Remove ${label}`}
                          onClick={() => setDraft({ ...draft, overrides: draft.overrides.filter((_, j) => j !== i) })}>Remove</button>
                      </div>
                      <label className="flex items-center gap-2 text-sm">
                        <input type="checkbox" className="h-4 w-4 accent-[var(--accent)]" aria-label={`Closed all day on ${label}`} checked={o.closed} onChange={(e) => setOverride(i, { closed: e.target.checked })} />
                        Closed all day
                      </label>
                      {!o.closed && <HoursEditor label={label} hours={o.hours} onChange={(h) => setOverride(i, { hours: h })} />}
                    </li>
                  );
                })}
              </ul>
            )}
            <button type="button" className={`${btn.secondary} ${btn.sm} self-start`}
              onClick={() => setDraft({ ...draft, overrides: [...draft.overrides, { date: "", name: "", closed: true, hours: [{ ...DEFAULT_HOURS }] }] })}>
              Add a date
            </button>
          </section>
          <div className="sticky bottom-[calc(max(env(safe-area-inset-bottom),12px)+60px)] z-10 flex flex-wrap items-center gap-2 rounded-b-2xl border-t border-line bg-surface px-5 py-3 md:bottom-0">
            <div aria-live="polite" className="min-w-0 flex-1 empty:hidden">
              {error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}
              {!error && showProblems && checked.problems.length > 0 && (
                <div role="alert" className="text-sm text-danger">
                  <p className="m-0 font-semibold">Fix these before saving:</p>
                  <ul className="m-0 pl-5">{checked.problems.map((p) => <li key={p}>{p}</li>)}</ul>
                </div>
              )}
            </div>
            {!error && !(showProblems && checked.problems.length) && <span className="flex-1 text-[13px] text-muted">{changed ? "Unsaved changes" : schedule ? "No changes" : ""}</span>}
            <button type="button" className={`${btn.secondary} ${btn.md}`} onClick={back}>Cancel</button>
            <button type="button" className={`${btn.primary} ${btn.md}`} disabled={busy || (!!schedule && !changed)} onClick={() => void save()}>
              {schedule ? "Save schedule" : "Create schedule"}
            </button>
          </div>
        </div>
        <SchedulePreviewPanel preview={preview} timezone={draft.timezone} problems={checked.problems.filter((p) => p !== "Give the schedule a name.")} />
      </div>
    </div>
  );
}

/** The schedule preview beside the editor; also used by onboarding's SLA template (T-403b-2) with the template's targets. */
export function SchedulePreviewPanel({ preview, timezone, problems, examplesHeading = "A target started now would be due" }: {
  preview: ReturnType<typeof previewSchedule> | null; timezone: string; problems: string[]; examplesHeading?: string;
}) {
  const viewerZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <aside aria-labelledby="bsc-preview" className={`${card} flex flex-col gap-4 p-5 xl:sticky xl:top-4 xl:w-[22rem] xl:shrink-0`}>
      <div className="flex flex-col gap-0.5">
        <h3 id="bsc-preview" className="m-0 text-[15px] font-semibold">Preview</h3>
        <p className="m-0 text-[13px] text-muted">Calculated the way SLA timers will count, in {timezone.replace(/_/g, " ")}.</p>
      </div>
      {!preview ? (
        <p className="m-0 text-sm text-muted">{problems.length ? "The preview appears once the hours are valid." : "Loading…"}</p>
      ) : (
        <>
          <p className="m-0 text-sm" role="status">
            <span className={`mr-2 inline-flex rounded-full border px-2 py-px text-[12px] font-semibold ${preview.openNow ? "border-success text-success" : "border-line text-muted"}`}>
              {preview.openNow ? "Open now" : "Closed now"}
            </span>
            {preview.nextChange !== null && (
              <span className="text-muted">{preview.openNow ? "Closes" : "Opens"} {formatInZone(timezone, preview.nextChange)}</span>
            )}
          </p>
          <table className="w-full border-collapse text-[13px]">
            <caption className="sr-only">Opening hours for the next 7 days</caption>
            <thead className="sr-only"><tr><th scope="col">Day</th><th scope="col">Hours</th></tr></thead>
            <tbody>
              {preview.days.map((d) => (
                <tr key={d.date} className="border-b border-line last:border-b-0">
                  <th scope="row" className="py-1.5 pr-3 text-left font-medium whitespace-nowrap">{d.label}</th>
                  <td className="py-1.5 tabular-nums">
                    <span className={d.hours === "Closed" ? "text-muted" : ""}>{d.hours}</span>
                    {d.note && <span className="ml-1 text-muted">· {d.note}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="m-0 text-[13px] text-muted">{formatMinutes(preview.weekMinutes)} open in the next 7 days.</p>
          <div className="flex flex-col gap-1.5">
            <h4 className="m-0 text-[13px] font-semibold">{examplesHeading}</h4>
            <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[13px]">
              {preview.examples.map((e) => (
                <div key={e.label} className="contents">
                  <dt className="text-muted">{e.label}</dt>
                  <dd className="m-0 tabular-nums">
                    {e.due === null ? "Not within 400 days" : formatInZone(timezone, e.due)}
                    {e.due !== null && viewerZone && viewerZone !== timezone && <span className="block text-muted">{formatInZone(viewerZone, e.due)} your time</span>}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        </>
      )}
    </aside>
  );
}

const formatMinutes = (m: number) => {
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r ? `${h} h ${r} min` : `${h} hour${h === 1 ? "" : "s"}`;
};
