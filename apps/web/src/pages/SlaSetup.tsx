import { useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { WEEKDAYS, type Weekday } from "@tickzy/shared/sla";
import { api, errorMessage } from "../lib/api.ts";
import { useCurrentWorkspace, useSession } from "../lib/session.ts";
import { draftToBody, previewSchedule, schedulesKey, timeZones, useSchedules, WEEKDAY_LABEL, type Schedule } from "../lib/business-hours.ts";
import { policiesKey, policyDraftToBody, targetsSummary, usePolicies, type Policy } from "../lib/sla-policies.ts";
import { checkTemplate, newSlaTemplate, templatePolicy, templateSchedule, type SlaTemplate } from "../lib/sla-template.ts";
import { btn, card, input } from "../components/ui.ts";
import { SchedulePreviewPanel } from "./settings/BusinessHours.tsx";

const timeInput = `${input} !h-9 !w-[8.5rem] tabular-nums`;
const hoursInput = `${input} !h-9 !w-24 tabular-nums`;

/**
 * Onboarding step 5 (T-403b-2, UX S11): business hours and a default SLA in one go. A workspace without policies gets
 * the template (Mon–Fri 09:00–17:00 in the admin's zone, first response 4 / resolution 24 business hours), previewed with
 * the same engine the timers use; "Create" saves the schedule, then the policy that counts in it. A workspace that
 * already has policies sees them and links to Settings instead — the template never adds a second catch-all.
 */
export function SlaSetup() {
  const session = useSession();
  const { current } = useCurrentWorkspace(session.data);
  const wsId = current?.workspace_id ?? null;
  const policies = usePolicies(wsId);
  const schedules = useSchedules(wsId);
  const [created, setCreated] = useState<string | null>(null);

  if (policies.isPending || schedules.isPending) return <p role="status" className="m-0 text-sm text-muted">Loading…</p>;
  if (policies.isError || schedules.isError) return <p role="alert" className="m-0 text-sm text-danger">{errorMessage(policies.error ?? schedules.error)}</p>;
  if (policies.data.data.length) return <SlaSummary policies={policies.data.data} schedules={schedules.data.data} created={created} />;
  return <SlaTemplateForm wsId={wsId} onCreated={setCreated} />;
}

function SlaSummary({ policies, schedules, created }: { policies: Policy[]; schedules: Schedule[]; created: string | null }) {
  const scheduleName = (id: string) => schedules.find((s) => s.id === id)?.name;
  const enabled = policies.some((p) => p.enabled);
  return (
    <section aria-labelledby="sla-setup-heading" className={`${card} flex flex-col gap-3 p-5`}>
      <h2 id="sla-setup-heading" className="m-0 text-lg font-semibold">Business hours and SLAs</h2>
      <div aria-live="polite" className="empty:hidden">{created && <p className="m-0 text-sm font-semibold text-success">{created}</p>}</div>
      <p className="m-0 text-sm text-muted">
        {enabled ? "New issues get the first enabled policy that matches them." : "Every policy is disabled, so no SLA clock starts. Enable one in Settings."}
      </p>
      <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="SLA policies">
        {policies.map((p) => (
          <li key={p.id} className="flex flex-col rounded-xl border border-line p-3">
            <span className="text-[14px] font-semibold [overflow-wrap:anywhere]">{p.name}{!p.enabled && <span className="ml-2 text-[12px] font-normal text-muted">Disabled</span>}</span>
            <span className="text-[13px] text-muted">{targetsSummary(p, scheduleName)}</span>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Link to="/settings/sla-policies" className={`${btn.secondary} ${btn.md} no-underline`}>SLA policies</Link>
        <Link to="/settings/business-hours" className={`${btn.secondary} ${btn.md} no-underline`}>Business hours</Link>
      </div>
    </section>
  );
}

function SlaTemplateForm({ wsId, onCreated }: { wsId: string | null; onCreated: (message: string) => void }) {
  const qc = useQueryClient();
  const [t, setT] = useState<SlaTemplate>(() => newSlaTemplate());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showProblems, setShowProblems] = useState(false);
  // The schedule already saved when the policy then failed: "Create" again updates it instead of making a second one.
  const [saved, setSaved] = useState<{ id: string; body: string } | null>(null);
  const zones = useMemo(() => timeZones(t.timezone), [t.timezone]);
  const [now] = useState(() => Date.now());
  const checked = checkTemplate(t);
  const preview = checked.definition ? previewSchedule(checked.definition, now, checked.targets) : null;
  const set = (patch: Partial<SlaTemplate>) => setT((prev) => ({ ...prev, ...patch }));
  const toggleDay = (d: Weekday, on: boolean) => set({ days: WEEKDAYS.filter((w) => (w === d ? on : t.days.includes(w))) });

  const create = async () => {
    setError(null);
    if (checked.problems.length) {
      setShowProblems(true);
      return;
    }
    setBusy(true);
    try {
      const body = draftToBody(templateSchedule(t));
      let id = saved?.id;
      if (!id) id = (await api<Schedule>("/v1/business-schedules", { method: "POST", workspaceId: wsId, body })).id;
      else if (saved?.body !== JSON.stringify(body)) await api(`/v1/business-schedules/${id}`, { method: "PATCH", workspaceId: wsId, body });
      setSaved({ id, body: JSON.stringify(body) });
      await api<Policy>("/v1/sla/policies", { method: "POST", workspaceId: wsId, body: policyDraftToBody(templatePolicy(t, id)) });
      onCreated(`Created ${t.scheduleName.trim()} and the ${t.policyName.trim()} policy. New issues get these targets from now on.`);
      await Promise.all([
        qc.invalidateQueries({ queryKey: schedulesKey(wsId) }),
        qc.invalidateQueries({ queryKey: policiesKey(wsId) }),
        qc.invalidateQueries({ queryKey: ["issues", wsId] }),
      ]);
    } catch (err) {
      setError(errorMessage(err));
      void qc.invalidateQueries({ queryKey: schedulesKey(wsId) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-5 xl:flex-row xl:items-start">
      <section aria-labelledby="sla-template-heading" className={`${card} flex min-w-0 flex-1 flex-col`}>
        <div className="flex flex-col gap-1 p-5">
          <h2 id="sla-template-heading" className="m-0 text-lg font-semibold">Business hours and a default SLA</h2>
          <p className="m-0 text-sm text-muted">
            Start from this template: one schedule and one policy for every issue. Targets count only while you're open. You can add policies for urgent
            issues or key accounts later in Settings.
          </p>
        </div>
        <fieldset className="m-0 flex min-w-0 flex-col gap-3 border-0 border-t border-line p-5">
          <legend className="float-left mb-1 w-full p-0 text-[15px] font-semibold">Business hours</legend>
          <label className="flex flex-col gap-1 text-[13px] font-semibold">Schedule name
            <input className={input} value={t.scheduleName} maxLength={80} onChange={(e) => set({ scheduleName: e.target.value })} />
          </label>
          <label className="flex flex-col gap-1 text-[13px] font-semibold">Time zone
            <select className={input} value={t.timezone} onChange={(e) => set({ timezone: e.target.value })}>
              {zones.map((z) => <option key={z} value={z}>{z.replace(/_/g, " ")}</option>)}
            </select>
          </label>
          <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
            <legend className="mb-1 p-0 text-[13px] font-semibold">Open days</legend>
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {WEEKDAYS.map((d) => (
                <label key={d} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" className="h-4 w-4 accent-[var(--accent)]" checked={t.days.includes(d)} onChange={(e) => toggleDay(d, e.target.checked)} />
                  {WEEKDAY_LABEL[d]}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="flex flex-col gap-1">
            <span className="text-[13px] font-semibold" id="sla-template-hours">Opening hours on open days</span>
            <div className="flex flex-wrap items-center gap-2" role="group" aria-labelledby="sla-template-hours">
              <input type="time" className={timeInput} aria-label="Opens" value={t.start} onChange={(e) => set({ start: e.target.value })} />
              <span aria-hidden="true" className="text-muted">–</span>
              <input type="time" className={timeInput} aria-label="Closes" value={t.end} onChange={(e) => set({ end: e.target.value })} />
            </div>
            <span className="text-[13px] text-muted">A closing time of 00:00 means midnight. Holidays and split hours can be added in Settings › Business hours.</span>
          </div>
        </fieldset>
        <fieldset className="m-0 flex min-w-0 flex-col gap-3 border-0 border-t border-line p-5">
          <legend className="float-left mb-1 w-full p-0 text-[15px] font-semibold">SLA targets</legend>
          <label className="flex flex-col gap-1 text-[13px] font-semibold">Policy name
            <input className={input} value={t.policyName} maxLength={80} onChange={(e) => set({ policyName: e.target.value })} />
          </label>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <label htmlFor="sla-template-firstResponseHours" className="w-44 font-semibold">First response within</label>
            <span className="flex items-center gap-2 whitespace-nowrap">
              <input id="sla-template-firstResponseHours" className={hoursInput} inputMode="decimal" aria-describedby="sla-template-unit" value={t.firstResponseHours} onChange={(e) => set({ firstResponseHours: e.target.value })} />
              <span className="text-muted">business hours</span>
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <label htmlFor="sla-template-resolutionHours" className="w-44 font-semibold">Resolution within</label>
            <span className="flex items-center gap-2 whitespace-nowrap">
              <input id="sla-template-resolutionHours" className={hoursInput} inputMode="decimal" aria-describedby="sla-template-unit" value={t.resolutionHours} onChange={(e) => set({ resolutionHours: e.target.value })} />
              <span className="text-muted">business hours</span>
            </span>
          </div>
          <p id="sla-template-unit" className="m-0 text-[13px] text-muted">Counted in business hours: only while the schedule above is open. Resolution pauses while an issue waits on the customer. You're warned at 80 % of each target.</p>
        </fieldset>
        <div className="flex flex-wrap items-center gap-2 rounded-b-2xl border-t border-line px-5 py-3">
          <div aria-live="polite" className="min-w-0 flex-1 empty:hidden">
            {error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}
            {!error && showProblems && checked.problems.length > 0 && (
              <div role="alert" className="text-sm text-danger">
                <p className="m-0 font-semibold">Fix these first:</p>
                <ul className="m-0 pl-5">{checked.problems.map((p) => <li key={p}>{p}</li>)}</ul>
              </div>
            )}
          </div>
          <button type="button" className={`${btn.primary} ${btn.md}`} disabled={busy} onClick={() => void create()}>
            {busy ? "Creating…" : "Create business hours and SLA"}
          </button>
        </div>
      </section>
      <SchedulePreviewPanel preview={preview} timezone={t.timezone} problems={checked.problems} examplesHeading="If a customer wrote now, these would be due" />
    </div>
  );
}
