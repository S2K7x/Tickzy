import { useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { WEEKDAYS, type Weekday } from "@tickzy/shared/sla";
import { errorMessage } from "../lib/api.ts";
import { previewSchedule, schedulesKey, timeZones, useSchedules, WEEKDAY_LABEL, weekSummary } from "../lib/business-hours.ts";
import { conditionsSummary, METRIC_HELP, METRIC_LABEL, policiesKey, targetsSummary, usePolicies } from "../lib/sla-policies.ts";
import {
  applySetup, checkSetupDraft, newSetupDraft, previewSetup, SETUP_METRICS, setupBody, SLA_TEMPLATES, templateSummary, templateValues,
  type SetupDraft,
} from "../lib/sla-setup.ts";
import { btn, card, input } from "../components/ui.ts";
import { SchedulePreviewPanel } from "./settings/BusinessHours.tsx";
import { RecentIssuesPreview } from "./settings/SlaPolicies.tsx";

/**
 * Onboarding step 5 (T-403b-2, UX S11): business hours and a default SLA template. Until an enabled policy exists the
 * admin picks a template, adjusts the hours and targets, previews both (the schedule with the shared engine, the policy
 * on recent issues on the server) and saves both in one request. Afterwards the step shows what is in place and links
 * to Settings for holidays, split hours and more policies.
 */
export function SlaSetup({ wsId }: { wsId: string | null }) {
  const policies = usePolicies(wsId);
  const schedules = useSchedules(wsId);
  if (policies.isPending || schedules.isPending) return <p role="status" className="m-0 text-sm text-muted">Loading…</p>;
  if (policies.isError || schedules.isError) return <p role="alert" className="m-0 text-sm text-danger">{errorMessage(policies.error ?? schedules.error)}</p>;
  const enabled = policies.data.data.filter((p) => p.enabled);
  if (enabled.length) {
    const scheduleName = (id: string) => schedules.data.data.find((s) => s.id === id)?.name;
    return (
      <section aria-labelledby="sla-setup-done" className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h2 id="sla-setup-done" className="m-0 text-lg font-semibold">SLAs are on</h2>
          <p className="m-0 text-sm text-muted">New issues get the first policy that matches. Running timers and breaches show in the inbox.</p>
        </div>
        <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="SLA policies in use">
          {enabled.map((p) => (
            <li key={p.id} className={`${card} flex flex-col gap-1 p-4`}>
              <span className="text-[15px] font-semibold [overflow-wrap:anywhere]">{p.name}</span>
              <span className="text-[13px] text-muted">{conditionsSummary(p.conditions)}</span>
              <span className="text-sm">{targetsSummary(p, scheduleName)}</span>
            </li>
          ))}
        </ul>
        {schedules.data.data.length > 0 && (
          <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm" aria-label="Business hours">
            {schedules.data.data.map((s) => (
              <li key={s.id}><span className="font-semibold">{s.name}</span> <span className="text-muted">· {s.timezone} · {weekSummary(s.weekly)}</span></li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap gap-2">
          <Link to="/settings/business-hours" className={`${btn.secondary} ${btn.md} no-underline`}>Holidays and hours</Link>
          <Link to="/settings/sla-policies" className={`${btn.secondary} ${btn.md} no-underline`}>All SLA policies</Link>
        </div>
      </section>
    );
  }
  return <SlaTemplateForm wsId={wsId} disabledPolicies={policies.data.data.length} />;
}

const timeInput = `${input} !h-9 !w-[8.5rem] tabular-nums`;
/** This form has no pause setting: the policy uses the default (paused while waiting on the customer). */
const RESOLUTION_HELP = "From the moment the issue opens until it is resolved. Pauses while you wait on the customer.";

function SlaTemplateForm({ wsId, disabledPolicies }: { wsId: string | null; disabledPolicies: number }) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<SetupDraft>(() => newSetupDraft());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showProblems, setShowProblems] = useState(false);
  const [now] = useState(() => Date.now());
  const zones = useMemo(() => timeZones(draft.timezone), [draft.timezone]);
  const checked = checkSetupDraft(draft);
  const body = setupBody(draft);
  const preview = checked.schedule ? previewSchedule(checked.schedule, now) : null;
  const set = (patch: Partial<SetupDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const toggleDay = (day: Weekday, on: boolean) => set({ days: on ? WEEKDAYS.filter((d) => d === day || draft.days.includes(d)) : draft.days.filter((d) => d !== day) });

  const save = async () => {
    setError(null);
    if (checked.problems.length) {
      setShowProblems(true);
      return;
    }
    setBusy(true);
    try {
      await applySetup(wsId, body);
      await Promise.all([
        qc.invalidateQueries({ queryKey: policiesKey(wsId) }),
        qc.invalidateQueries({ queryKey: schedulesKey(wsId) }),
        qc.invalidateQueries({ queryKey: ["issues", wsId] }),
      ]);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-lg font-semibold">Business hours and SLAs</h2>
        <p className="m-0 text-sm text-muted">
          Pick a starting point, adjust it, and save. Every new issue then gets response and resolution targets, and the inbox warns before they're missed.
          You can add holidays, split hours and policies for urgent issues or key accounts later in Settings.
        </p>
        {disabledPolicies > 0 && (
          <p className="m-0 text-sm">
            This workspace has {disabledPolicies} SLA polic{disabledPolicies === 1 ? "y" : "ies"}, none of them switched on.{" "}
            <Link to="/settings/sla-policies" className="font-semibold text-fg underline underline-offset-2">Review them in Settings</Link> or start from a template here.
          </p>
        )}
      </div>
      <div className="flex flex-col gap-5 xl:flex-row xl:items-start">
        <div className={`${card} @container flex min-w-0 flex-1 flex-col`}>
          <fieldset className="m-0 flex flex-col gap-3 border-0 p-5">
            <legend className="float-left mb-3 p-0 text-[15px] font-semibold">Start from a template</legend>
            <div className="clear-left grid grid-cols-1 gap-2 @2xl:grid-cols-3">
              {SLA_TEMPLATES.map((t) => (
                // The label stretches over the card (after:inset-0), so the whole card picks the template; its name stays short.
                <div key={t.id} className={`relative flex flex-col gap-1 rounded-xl border p-3 ${draft.template === t.id ? "border-fg/40 bg-surface-2" : "border-line hover:bg-surface-2"}`}>
                  <label className="flex cursor-pointer items-center gap-2 text-[14px] font-semibold after:absolute after:inset-0 after:content-['']">
                    <input type="radio" name="sla-template" className="relative z-[1] h-4 w-4 accent-[var(--accent)]" checked={draft.template === t.id}
                      aria-describedby={`tpl-${t.id}`} onChange={() => set(templateValues(t))} />
                    {t.name}
                  </label>
                  <span id={`tpl-${t.id}`} className="flex flex-col gap-1">
                    <span className="text-[13px] text-muted">{t.description}</span>
                    <span className="text-[12px] text-muted">{templateSummary(t)}</span>
                  </span>
                </div>
              ))}
            </div>
          </fieldset>

          <section aria-labelledby="sla-setup-hours" className="flex flex-col gap-3 border-t border-line p-5">
            <h3 id="sla-setup-hours" className="m-0 text-[15px] font-semibold">Business hours</h3>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <label className="flex flex-col gap-1 text-[13px] font-semibold">Name
                <input className={input} value={draft.scheduleName} maxLength={80} onChange={(e) => set({ scheduleName: e.target.value })} />
              </label>
              <label className="flex flex-col gap-1 text-[13px] font-semibold">Time zone
                <select className={input} value={draft.timezone} onChange={(e) => set({ timezone: e.target.value })}>
                  {zones.map((z) => <option key={z} value={z}>{z.replace(/_/g, " ")}</option>)}
                </select>
              </label>
            </div>
            <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
              <legend className="mb-1 p-0 text-[13px] font-semibold">Open on</legend>
              <div className="flex flex-wrap gap-x-4 gap-y-2">
                {WEEKDAYS.map((day) => (
                  <label key={day} className="flex items-center gap-2 text-sm">
                    <input type="checkbox" className="h-4 w-4 accent-[var(--accent)]" checked={draft.days.includes(day)} onChange={(e) => toggleDay(day, e.target.checked)} />
                    {WEEKDAY_LABEL[day]}
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1 text-[13px] font-semibold">Opens
                <input type="time" className={timeInput} value={draft.opens} onChange={(e) => set({ opens: e.target.value })} />
              </label>
              <label className="flex flex-col gap-1 text-[13px] font-semibold">Closes
                <input type="time" className={timeInput} value={draft.closes} onChange={(e) => set({ closes: e.target.value })} />
              </label>
              <span className="pb-2 text-[13px] text-muted">A closing time of 00:00 means midnight.</span>
            </div>
          </section>

          <section aria-labelledby="sla-setup-targets" className="flex flex-col gap-3 border-t border-line p-5">
            <div className="flex flex-col gap-0.5">
              <h3 id="sla-setup-targets" className="m-0 text-[15px] font-semibold">Default SLA policy</h3>
              <p className="m-0 text-[13px] text-muted">Applies to every issue. Leave a target empty to skip it.</p>
            </div>
            <label className="flex flex-col gap-1 text-[13px] font-semibold md:w-1/2">Policy name
              <input className={input} value={draft.policyName} maxLength={80} onChange={(e) => set({ policyName: e.target.value })} />
            </label>
            <ul className="m-0 flex list-none flex-col p-0">
              {SETUP_METRICS.map((m) => (
                <li key={m} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line py-3 last:border-b-0">
                  <label className="w-32 text-sm font-medium" htmlFor={`sla-target-${m}`}>{METRIC_LABEL[m]}</label>
                  <span className="flex items-center gap-2">
                    <input id={`sla-target-${m}`} inputMode="decimal" className={`${input} !h-9 !w-24 tabular-nums`} value={draft.targets[m]} aria-describedby={`sla-help-${m}`}
                      onChange={(e) => set({ targets: { ...draft.targets, [m]: e.target.value } })} />
                    <span className="text-sm text-muted">hours</span>
                  </span>
                  <span id={`sla-help-${m}`} className="basis-full text-[12px] text-muted">{m === "resolution" ? RESOLUTION_HELP : METRIC_HELP[m]}</span>
                </li>
              ))}
            </ul>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[var(--accent)]" checked={draft.businessHours} onChange={(e) => set({ businessHours: e.target.checked })} />
              <span>Count only during business hours<span className="block text-[13px] text-muted">Off: nights, weekends and holidays count too.</span></span>
            </label>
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
            <button type="button" className={`${btn.primary} ${btn.md}`} disabled={busy} onClick={() => void save()}>Save business hours and SLA</button>
          </div>
        </div>
        <div className="flex flex-col gap-5 xl:w-[24rem] xl:shrink-0">
          <SchedulePreviewPanel preview={preview} timezone={draft.timezone} problems={checked.problems} placement="" />
          <RecentIssuesPreview request={body} run={() => previewSetup(wsId, body)} problems={checked.problems} placement=""
            description="How this policy would have done on the latest 50 issues, replayed with these business hours. Nothing is saved."
            staleText="The template changed since this preview. Run it again to update." />
        </div>
      </div>
    </div>
  );
}
