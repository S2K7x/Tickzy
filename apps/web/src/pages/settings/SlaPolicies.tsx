import { useMemo, useState } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { PRIORITIES, type StatusCategory } from "@tickzy/shared/lifecycle";
import { SLA_METRICS, type SlaMetric } from "@tickzy/shared/sla";
import { api, errorMessage } from "../../lib/api.ts";
import { useCurrentWorkspace, useSession } from "../../lib/session.ts";
import { formatInZone, useSchedules, type Schedule } from "../../lib/business-hours.ts";
import { useAccount, useAccounts } from "../../lib/accounts.ts";
import { CHANNEL_LABEL, CHANNELS, PRIORITY_LABEL, STATUS_LABEL } from "../../lib/issues.ts";
import {
  checkPolicyDraft, conditionsSummary, isCatchAll, METRIC_HELP, METRIC_LABEL, moveId, newPolicyDraft, OUTCOME_LABEL, PAUSABLE, pauseSummary,
  policiesKey, policyDraftFrom, policyDraftToBody, previewPolicy, previewSentence, targetsSummary, usePolicies,
  type Outcome, type Policy, type PolicyDraft, type PreviewResult, type PreviewRow,
} from "../../lib/sla-policies.ts";
import { btn, card, input } from "../../components/ui.ts";

/** Route component: `?policy=new|slp_…` opens the editor (URLs are the source of truth for view state). */
export function SlaPoliciesPage() {
  const search = useSearch({ strict: false }) as { policy?: string };
  return <SlaPolicies editing={search.policy} />;
}

const ordinal = (n: number) => `${n}${n % 10 === 1 && n % 100 !== 11 ? "st" : n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th"}`;

/**
 * Settings › SLA policies (T-403b, FR-5.2, ux-spec S10/W8): ordered policies — the first enabled one whose conditions
 * match an issue applies. Reorder by drag and drop or Move up/down; edit conditions, targets with schedules, pause
 * rules and the warning threshold; preview a draft on the latest issues before saving. Admins only.
 */
export function SlaPolicies({ editing }: { editing?: string }) {
  const session = useSession();
  const { current } = useCurrentWorkspace(session.data);
  const wsId = current?.workspace_id ?? null;
  const isAdmin = current?.role === "admin";
  const q = usePolicies(wsId, isAdmin);
  const schedules = useSchedules(wsId, isAdmin);

  if (current && !isAdmin) {
    return (
      <div className="flex flex-col gap-2">
        <h2 className="m-0 text-lg font-semibold">SLA policies</h2>
        <p className="m-0 text-sm text-muted">Only admins can change SLA policies.</p>
      </div>
    );
  }
  const pending = q.isPending || schedules.isPending;
  const failed = q.error ?? schedules.error;
  if (editing) {
    if (pending) return <p role="status" className="m-0 text-sm text-muted">Loading…</p>;
    if (failed) return <p role="alert" className="m-0 text-sm text-danger">{errorMessage(failed)}</p>;
    const policy = editing === "new" ? null : q.data!.data.find((p) => p.id === editing);
    if (editing !== "new" && !policy) {
      return (
        <div className="flex flex-col gap-2">
          <h2 className="m-0 text-lg font-semibold">SLA policies</h2>
          <p role="alert" className="m-0 text-sm text-danger">This policy doesn't exist or was archived.</p>
          <Link to="/settings/sla-policies" className="text-sm font-semibold text-accent-fg underline underline-offset-2">Back to SLA policies</Link>
        </div>
      );
    }
    return <PolicyEditor key={editing} wsId={wsId} policy={policy ?? null} policies={q.data!.data} schedules={schedules.data!.data} />;
  }
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 className="m-0 text-lg font-semibold">SLA policies</h2>
          <p className="m-0 text-sm text-muted">
            Policies are checked from the top. The first enabled policy whose conditions match an issue sets its targets. Drag a policy, or use Move up and
            Move down, to change the order. Changes apply to clocks that start afterwards; running clocks keep their amount.
          </p>
        </div>
        <Link to="/settings/sla-policies" search={{ policy: "new" }} className={`${btn.primary} ${btn.md} no-underline`}>New policy</Link>
      </div>
      {pending && <p role="status" className="m-0 text-sm text-muted">Loading…</p>}
      {failed && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(failed)}</p>}
      {q.data && schedules.data && (q.data.data.length === 0 ? (
        <section className={`${card} flex flex-col gap-2 p-5`}>
          <h3 className="m-0 text-[15px] font-semibold">No SLA policies yet</h3>
          <p className="m-0 text-sm text-muted">Until you add one, issues have no SLA targets: no deadlines, warnings or breaches.</p>
          {schedules.data.data.length === 0 && (
            <p className="m-0 text-sm text-muted">
              Targets count around the clock unless they use a schedule.{" "}
              <Link to="/settings/business-hours" className="font-semibold text-accent-fg underline underline-offset-2">Set business hours</Link> first if your team isn't 24/7.
            </p>
          )}
        </section>
      ) : (
        <PolicyList wsId={wsId} policies={q.data.data} schedules={schedules.data.data} />
      ))}
    </div>
  );
}

function PolicyList({ wsId, policies, schedules }: { wsId: string | null; policies: Policy[]; schedules: Schedule[] }) {
  const qc = useQueryClient();
  const [order, setOrder] = useState<string[] | null>(null); // optimistic order while saving
  const [dragging, setDragging] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ids = order ?? policies.map((p) => p.id);
  const byId = new Map(policies.map((p) => [p.id, p]));
  const shown = ids.map((id) => byId.get(id)).filter((p): p is Policy => !!p);
  const scheduleName = (id: string) => schedules.find((s) => s.id === id)?.name;

  const reorder = async (next: string[], moved: Policy) => {
    if (next.join() === ids.join()) return;
    setOrder(next);
    setError(null);
    setStatus(null);
    try {
      const res = await api<{ data: Policy[] }>("/v1/sla/policies/reorder", { method: "POST", workspaceId: wsId, body: { ids: next } });
      qc.setQueryData(policiesKey(wsId), res);
      setStatus(`${moved.name} moved to position ${next.indexOf(moved.id) + 1}.`);
    } catch (err) {
      setError(errorMessage(err));
      await qc.invalidateQueries({ queryKey: policiesKey(wsId) });
    } finally {
      setOrder(null);
    }
  };

  // The first enabled catch-all hides every enabled policy below it.
  const catchAll = shown.find((p) => p.enabled && isCatchAll(p.conditions));
  return (
    <div className="flex flex-col gap-3">
      <ol className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Policies in evaluation order">
        {shown.map((p, i) => (
          <PolicyRow
            key={p.id} wsId={wsId} policy={p} index={i} count={shown.length} dragging={dragging === p.id}
            hiddenBy={catchAll && shown.indexOf(catchAll) < i && p.enabled ? catchAll.name : null}
            summary={targetsSummary(p, scheduleName)}
            onMove={(to) => void reorder(moveId(ids, p.id, to), p)}
            onDragStart={() => setDragging(p.id)} onDragEnd={() => setDragging(null)}
            onDrop={() => {
              const src = dragging && byId.get(dragging);
              setDragging(null);
              if (src) void reorder(moveId(ids, src.id, i), src);
            }}
          />
        ))}
      </ol>
      <div aria-live="polite" className="empty:hidden">
        {error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}
        {!error && status && <p className="m-0 text-[13px] text-muted">{status}</p>}
      </div>
    </div>
  );
}

function PolicyRow(props: {
  wsId: string | null; policy: Policy; index: number; count: number; dragging: boolean; hiddenBy: string | null; summary: string;
  onMove: (to: number) => void; onDragStart: () => void; onDragEnd: () => void; onDrop: () => void;
}) {
  const { wsId, policy: p, index, count } = props;
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const patch = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/sla/policies/${p.id}`, { method: "PATCH", workspaceId: wsId, body });
      await qc.invalidateQueries({ queryKey: policiesKey(wsId) });
    } catch (err) {
      setError(errorMessage(err));
      setConfirm(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <li
      className={`${card} flex gap-3 p-4 ${props.dragging ? "opacity-50" : ""} ${over ? "ring-2 ring-[var(--accent)]" : ""}`}
      aria-labelledby={`slp-${p.id}`}
      draggable onDragStart={(e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", p.id); props.onDragStart(); }}
      onDragEnd={props.onDragEnd}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); props.onDrop(); }}
      data-testid="policy-row"
    >
      <span aria-hidden="true" className="flex h-8 w-6 shrink-0 cursor-grab select-none items-center justify-center text-muted" title="Drag to reorder">⋮⋮</span>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-semibold text-muted tabular-nums">{index + 1}.</span>
          <h3 id={`slp-${p.id}`} className="m-0 min-w-0 flex-1 text-[15px] font-semibold [overflow-wrap:anywhere]">{p.name}</h3>
          <span className={`inline-flex rounded-full border px-2 py-px text-[12px] font-semibold ${p.enabled ? "border-success text-success" : "border-line text-muted"}`}>
            {p.enabled ? "Enabled" : "Disabled"}
          </span>
        </div>
        <p className="m-0 text-sm">{conditionsSummary(p.conditions)}</p>
        <p className="m-0 text-[13px] text-muted tabular-nums">{props.summary}</p>
        <p className="m-0 text-[13px] text-muted">{pauseSummary(p.pause_resolution_in)} · warn at {p.warn_percent}%</p>
        {props.hiddenBy && (
          <p className="m-0 rounded-[10px] bg-warn-soft px-3 py-2 text-[13px] text-fg">Never applies: “{props.hiddenBy}” above it matches every issue. Move this policy up or give that one conditions.</p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={`${btn.ghost} ${btn.sm}`} disabled={index === 0} aria-label={`Move up ${p.name}`} onClick={() => props.onMove(index - 1)}>Move up</button>
          <button type="button" className={`${btn.ghost} ${btn.sm}`} disabled={index === count - 1} aria-label={`Move down ${p.name}`} onClick={() => props.onMove(index + 1)}>Move down</button>
          <span className="flex-1" />
          <button type="button" className={`${btn.secondary} ${btn.sm}`} disabled={busy} aria-label={`${p.enabled ? "Disable" : "Enable"} ${p.name}`} onClick={() => void patch({ enabled: !p.enabled })}>
            {p.enabled ? "Disable" : "Enable"}
          </button>
          <Link to="/settings/sla-policies" search={{ policy: p.id }} className={`${btn.secondary} ${btn.sm} no-underline`} aria-label={`Edit ${p.name}`}>Edit</Link>
          {confirm ? (
            <>
              <button type="button" className={`${btn.dangerSolid} ${btn.sm}`} disabled={busy} onClick={() => void patch({ archived: true })}>Archive policy</button>
              <button type="button" className={`${btn.ghost} ${btn.sm}`} onClick={() => setConfirm(false)}>Cancel</button>
            </>
          ) : (
            <button type="button" className={`${btn.danger} ${btn.sm}`} aria-label={`Archive ${p.name}`} onClick={() => setConfirm(true)}>Archive</button>
          )}
        </div>
        {confirm && <p className="m-0 text-[13px] text-muted">New issues stop using this policy. Clocks already running on issues keep their deadlines.</p>}
        <div aria-live="polite" className="empty:hidden">{error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}</div>
      </div>
    </li>
  );
}

// ── Editor ────────────────────────────────────────────────────────────────────────────────────────────────────────
const check = "h-4 w-4 accent-[var(--accent)]";
const chip = "inline-flex items-center gap-2 rounded-[10px] border border-line px-3 py-1.5 text-sm has-[:checked]:border-fg/40 has-[:checked]:bg-surface-2";

function toggle<T>(list: readonly T[], v: T, on: boolean): T[] {
  return on ? (list.includes(v) ? [...list] : [...list, v]) : list.filter((x) => x !== v);
}

function PolicyEditor({ wsId, policy, policies, schedules }: { wsId: string | null; policy: Policy | null; policies: Policy[]; schedules: Schedule[] }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const initial = useMemo(() => (policy ? policyDraftFrom(policy) : newPolicyDraft(schedules.length === 1 ? [schedules[0]!.id] : [])), [policy, schedules]);
  const [draft, setDraft] = useState<PolicyDraft>(initial);
  const others = policies.filter((p) => p.id !== policy?.id);
  const initialPosition = policy ? policies.findIndex((p) => p.id === policy.id) : others.length;
  const [position, setPosition] = useState(initialPosition);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showProblems, setShowProblems] = useState(false);
  const problems = checkPolicyDraft(draft);
  const body = policyDraftToBody(draft);
  const changed = JSON.stringify(body) !== JSON.stringify(policyDraftToBody(initial)) || position !== initialPosition;
  const back = () => void navigate({ to: "/settings/sla-policies", search: {} });
  const setTarget = (m: SlaMetric, patch: Partial<PolicyDraft["targets"][SlaMetric]>) => setDraft((d) => ({ ...d, targets: { ...d.targets, [m]: { ...d.targets[m], ...patch } } }));

  const save = async () => {
    setError(null);
    if (problems.length) {
      setShowProblems(true);
      return;
    }
    setBusy(true);
    try {
      const saved = policy
        ? await api<Policy>(`/v1/sla/policies/${policy.id}`, { method: "PATCH", workspaceId: wsId, body })
        : await api<Policy>("/v1/sla/policies", { method: "POST", workspaceId: wsId, body });
      if (position !== (policy ? initialPosition : others.length)) {
        await api("/v1/sla/policies/reorder", { method: "POST", workspaceId: wsId, body: { ids: moveId([...others.map((p) => p.id), saved.id], saved.id, position) } });
      }
      await qc.invalidateQueries({ queryKey: policiesKey(wsId) });
      back();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const title = policy ? `Edit ${policy.name}` : "New policy";
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <Link to="/settings/sla-policies" className="self-start text-[13px] font-medium text-muted no-underline hover:text-fg">← SLA policies</Link>
        <h2 className="m-0 text-lg font-semibold [overflow-wrap:anywhere]">{title}</h2>
        {policy && <p className="m-0 text-sm text-muted">Changes apply to clocks that start after saving. Clocks already running keep their amount.</p>}
      </div>
      <div className="flex flex-col gap-5 xl:flex-row xl:items-start">
        <div className={`${card} flex min-w-0 flex-1 flex-col`}>
          <section aria-labelledby="slp-general" className="flex flex-col gap-3 p-5">
            <h3 id="slp-general" className="m-0 text-[15px] font-semibold">Name and order</h3>
            <label className="flex flex-col gap-1 text-[13px] font-semibold">Name
              <input className={input} value={draft.name} maxLength={80} placeholder="Enterprise" onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </label>
            <label className="flex flex-col gap-1 text-[13px] font-semibold">Position
              <select className={input} value={position} onChange={(e) => setPosition(Number(e.target.value))} aria-describedby="slp-pos-help">
                {Array.from({ length: others.length + 1 }, (_, i) => (
                  <option key={i} value={i}>
                    {i === 0 ? "1st — checked first" : `${ordinal(i + 1)} — after “${others[i - 1]!.name}”`}
                  </option>
                ))}
              </select>
              <span id="slp-pos-help" className="font-normal text-muted">Policies are checked from the top; the first enabled match applies.</span>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" className={check} checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} />
              Enabled
            </label>
          </section>
          <section aria-labelledby="slp-conditions" className="flex flex-col gap-4 border-t border-line p-5">
            <div className="flex flex-col gap-0.5">
              <h3 id="slp-conditions" className="m-0 text-[15px] font-semibold">Applies to</h3>
              <p className="m-0 text-[13px] text-muted">An issue must meet every condition you set. Leave a condition empty to accept any value. No conditions = every issue.</p>
            </div>
            <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
              <legend className="mb-2 p-0 text-[13px] font-semibold">Priority</legend>
              <div className="flex flex-wrap gap-2">
                {PRIORITIES.map((pr) => (
                  <label key={pr} className={chip}>
                    <input type="checkbox" className={check} checked={draft.priority.includes(pr)} onChange={(e) => setDraft({ ...draft, priority: toggle(draft.priority, pr, e.target.checked) })} />
                    {PRIORITY_LABEL[pr]}
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
              <legend className="mb-2 p-0 text-[13px] font-semibold">Channel</legend>
              <div className="flex flex-wrap gap-2">
                {CHANNELS.map((ch) => (
                  <label key={ch} className={chip}>
                    <input type="checkbox" className={check} checked={draft.channel.includes(ch)} onChange={(e) => setDraft({ ...draft, channel: toggle(draft.channel, ch, e.target.checked) })} />
                    {CHANNEL_LABEL[ch]}
                  </label>
                ))}
              </div>
            </fieldset>
            <label className="flex flex-col gap-1 text-[13px] font-semibold">Account tier
              <input className={input} value={draft.tiers} placeholder="enterprise, growth" onChange={(e) => setDraft({ ...draft, tiers: e.target.value })} aria-describedby="slp-tier-help" />
              <span id="slp-tier-help" className="font-normal text-muted">Comma-separated, as written on accounts. Issues without an account never match a tier.</span>
            </label>
            <AccountPicker wsId={wsId} selected={draft.accountIds} onChange={(accountIds) => setDraft({ ...draft, accountIds })} />
          </section>
          <section aria-labelledby="slp-targets" className="flex flex-col gap-3 border-t border-line p-5">
            <div className="flex flex-col gap-0.5">
              <h3 id="slp-targets" className="m-0 text-[15px] font-semibold">Targets</h3>
              <p className="m-0 text-[13px] text-muted">
                Each target counts only while one of its schedules is open; with no schedule it counts around the clock.{" "}
                {schedules.length === 0 && <><Link to="/settings/business-hours" className="font-semibold text-accent-fg underline underline-offset-2">Add business hours</Link> to use them.</>}
              </p>
            </div>
            <ul className="m-0 flex list-none flex-col p-0">
              {SLA_METRICS.map((m) => {
                const t = draft.targets[m];
                const label = METRIC_LABEL[m];
                return (
                  <li key={m} className="flex flex-col gap-2 border-b border-line py-3 last:border-b-0">
                    <label className="flex items-center gap-2 text-sm font-medium">
                      <input type="checkbox" className={check} checked={t.on} onChange={(e) => setTarget(m, { on: e.target.checked })} />
                      {label}
                    </label>
                    <p className="m-0 text-[13px] text-muted">{METRIC_HELP[m]}</p>
                    {t.on && (
                      <div className="flex flex-col gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <input type="number" inputMode="decimal" min={1} className={`${input} !h-9 !w-28 tabular-nums`} aria-label={`${label} target`} value={t.amount}
                            onChange={(e) => setTarget(m, { amount: e.target.value })} />
                          <select className={`${input} !h-9 !w-32`} aria-label={`${label} unit`} value={t.unit} onChange={(e) => setTarget(m, { unit: e.target.value as "minutes" | "hours" })}>
                            <option value="minutes">minutes</option>
                            <option value="hours">hours</option>
                          </select>
                        </div>
                        {schedules.length > 0 && (
                          <fieldset className="m-0 flex flex-wrap items-center gap-x-4 gap-y-1 border-0 p-0">
                            <legend className="sr-only">{label}: counts during</legend>
                            <span aria-hidden="true" className="text-[13px] text-muted">Counts during:</span>
                            {schedules.map((s) => (
                              <label key={s.id} className="flex items-center gap-2 text-[13px]">
                                <input type="checkbox" className={check} checked={t.scheduleIds.includes(s.id)} onChange={(e) => setTarget(m, { scheduleIds: toggle(t.scheduleIds, s.id, e.target.checked) })} />
                                {s.name}
                              </label>
                            ))}
                            {t.scheduleIds.length === 0 && <span className="text-[13px] text-muted">(none ticked: around the clock)</span>}
                          </fieldset>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
          <section aria-labelledby="slp-pause" className="flex flex-col gap-3 border-t border-line p-5">
            <h3 id="slp-pause" className="m-0 text-[15px] font-semibold">Pauses and warnings</h3>
            <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
              <legend className="mb-1 p-0 text-[13px] font-semibold">Pause the resolution clock while the issue is</legend>
              <div className="flex flex-wrap gap-2">
                {PAUSABLE.map((s: StatusCategory) => (
                  <label key={s} className={chip}>
                    <input type="checkbox" className={check} checked={draft.pause.includes(s)} onChange={(e) => setDraft({ ...draft, pause: toggle(draft.pause, s, e.target.checked) })} />
                    {STATUS_LABEL[s]}
                  </label>
                ))}
              </div>
              <span className="text-[13px] text-muted">Response targets never pause.</span>
            </fieldset>
            <label className="flex flex-col gap-1 text-[13px] font-semibold">Warn when this much of a target is used (%)
              <input type="number" min={50} max={99} className={`${input} !h-9 !w-28 tabular-nums`} value={draft.warn} onChange={(e) => setDraft({ ...draft, warn: e.target.value })} />
            </label>
          </section>
          <div className="sticky bottom-[calc(max(env(safe-area-inset-bottom),12px)+60px)] z-10 flex flex-wrap items-center gap-2 rounded-b-2xl border-t border-line bg-surface px-5 py-3 md:bottom-0">
            <div aria-live="polite" className="min-w-0 flex-1 empty:hidden">
              {error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}
              {!error && showProblems && problems.length > 0 && (
                <div role="alert" className="text-sm text-danger">
                  <p className="m-0 font-semibold">Fix these before saving:</p>
                  <ul className="m-0 pl-5">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
                </div>
              )}
            </div>
            {!error && !(showProblems && problems.length) && <span className="flex-1 text-[13px] text-muted">{changed ? "Unsaved changes" : policy ? "No changes" : ""}</span>}
            <button type="button" className={`${btn.secondary} ${btn.md}`} onClick={back}>Cancel</button>
            <button type="button" className={`${btn.primary} ${btn.md}`} disabled={busy || (!!policy && !changed)} onClick={() => void save()}>
              {policy ? "Save policy" : "Create policy"}
            </button>
          </div>
        </div>
        <PreviewPanel wsId={wsId} body={body} problems={problems.filter((p) => p !== "Give the policy a name.")} replaces={policy?.id} position={position} />
      </div>
    </div>
  );
}

function AccountPicker({ wsId, selected, onChange }: { wsId: string | null; selected: string[]; onChange: (ids: string[]) => void }) {
  const [q, setQ] = useState("");
  const results = useAccounts(wsId, q.trim());
  const found = (results.data?.pages.flatMap((p) => p.data) ?? []).filter((a) => !selected.includes(a.id)).slice(0, 8);
  return (
    <div className="flex flex-col gap-2">
      <span id="slp-accounts" className="text-[13px] font-semibold">Accounts</span>
      {selected.length > 0 && (
        <ul className="m-0 flex list-none flex-wrap gap-2 p-0" aria-labelledby="slp-accounts">
          {selected.map((id) => <SelectedAccount key={id} wsId={wsId} id={id} onRemove={() => onChange(selected.filter((x) => x !== id))} />)}
        </ul>
      )}
      <input className={`${input} !h-9`} type="search" value={q} placeholder="Search accounts to add" aria-label="Search accounts to add" onChange={(e) => setQ(e.target.value)} />
      {q.trim() && (
        <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label="Matching accounts">
          {results.isPending && <li className="text-[13px] text-muted">Searching…</li>}
          {results.data && found.length === 0 && <li className="text-[13px] text-muted">No matching accounts.</li>}
          {found.map((a) => (
            <li key={a.id}>
              <button type="button" className={`${btn.ghost} ${btn.sm} !px-2`} onClick={() => { onChange([...selected, a.id]); setQ(""); }}>
                + {a.name}{a.tier ? ` · ${a.tier}` : ""}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SelectedAccount({ wsId, id, onRemove }: { wsId: string | null; id: string; onRemove: () => void }) {
  const a = useAccount(wsId, id);
  const name = a.data?.name ?? (a.isError ? "Deleted account" : "Loading…");
  return (
    <li className="inline-flex items-center gap-1 rounded-full border border-line py-0.5 pl-3 pr-1 text-[13px]">
      {name}
      <button type="button" className="inline-flex h-6 w-6 items-center justify-center rounded-full text-muted hover:bg-surface-2 hover:text-fg" aria-label={`Remove ${name}`} onClick={onRemove}>×</button>
    </li>
  );
}

// ── Preview on recent issues ──────────────────────────────────────────────────────────────────────────────────────
const OUTCOME_TONE: Record<Outcome, string> = {
  met: "border-success text-success",
  missed: "border-danger text-danger",
  running: "border-line text-fg",
  paused: "border-line text-muted",
  canceled: "border-line text-muted",
};

function PreviewPanel({ wsId, body, problems, replaces, position }: { wsId: string | null; body: ReturnType<typeof policyDraftToBody>; problems: string[]; replaces?: string; position: number }) {
  const request = { policy: { ...body, name: body.name || "Draft" }, ...(replaces ? { replaces } : {}), position };
  return (
    <RecentIssuesPreview request={request} run={() => previewPolicy(wsId, request)} problems={problems}
      description="Which of the latest 50 issues this policy would take at this position, and how its targets would have done on what really happened. Nothing is saved."
      staleText="The policy changed since this preview. Run it again to update." />
  );
}

/**
 * "Preview on recent issues" (UX W8): runs a server preview on demand and lists the issues the draft would take with
 * each target's outcome. Shared by Settings › SLA policies and onboarding step 5. `request` identifies the draft (stale marker).
 */
export function RecentIssuesPreview({ request, run, problems, description, staleText, placement = "xl:sticky xl:top-4 xl:w-[26rem] xl:shrink-0" }: {
  request: unknown; run: () => Promise<PreviewResult>; problems: string[]; description: string; staleText: string; placement?: string;
}) {
  const [result, setResult] = useState<{ for: string; data: PreviewResult } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = JSON.stringify(request);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      setResult({ for: key, data: await run() });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const stale = result && result.for !== key;
  const taken = result?.data.data.filter((r) => r.match.kind === "draft") ?? [];
  const elsewhere = result?.data.data.filter((r) => r.match.kind !== "draft") ?? [];
  return (
    <aside aria-labelledby="slp-preview" className={`${card} flex flex-col gap-4 p-5 ${placement}`}>
      <div className="flex flex-col gap-0.5">
        <h3 id="slp-preview" className="m-0 text-[15px] font-semibold">Preview on recent issues</h3>
        <p className="m-0 text-[13px] text-muted">{description}</p>
      </div>
      <button type="button" className={`${btn.secondary} ${btn.md} self-start`} disabled={busy || problems.length > 0} onClick={() => void go()}>
        {result ? "Run the preview again" : "Run preview"}
      </button>
      {problems.length > 0 && <p className="m-0 text-[13px] text-muted">Fix the form first: {problems[0]}</p>}
      <div aria-live="polite" className="flex flex-col gap-3 empty:hidden">
        {busy && <p role="status" className="m-0 text-sm text-muted">Replaying recent issues…</p>}
        {error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}
        {result && !busy && (
          <>
            {stale && <p className="m-0 rounded-[10px] bg-surface-2 px-3 py-2 text-[13px]">{staleText}</p>}
            <p className="m-0 text-sm" data-testid="preview-summary">{previewSentence(result.data.summary)}</p>
            {taken.length > 0 && (
              <ul className="m-0 flex list-none flex-col p-0" aria-label="Issues this policy would take">
                {taken.map((r) => <PreviewIssue key={r.id} row={r} />)}
              </ul>
            )}
            {elsewhere.length > 0 && (
              <details className="text-[13px]">
                <summary className="cursor-pointer font-semibold">
                  {elsewhere.length} other issue{elsewhere.length === 1 ? "" : "s"}: {result.data.summary.other_policy} to another policy, {result.data.summary.no_policy} to none
                </summary>
                <ul className="m-0 mt-2 flex list-none flex-col gap-1 p-0">
                  {elsewhere.map((r) => (
                    <li key={r.id} className="flex flex-wrap gap-x-2">
                      <Link to="/inbox" search={{ issue: r.key } as never} className="font-semibold tabular-nums text-fg">{r.key}</Link>
                      <span className="min-w-0 flex-1 truncate">{r.title}</span>
                      <span className="text-muted">{r.match.kind === "policy" ? `→ ${r.match.name}` : "→ no policy"}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </>
        )}
      </div>
    </aside>
  );
}

function PreviewIssue({ row: r }: { row: PreviewRow }) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  return (
    <li className="flex flex-col gap-1.5 border-b border-line py-2.5 last:border-b-0">
      <div className="flex min-w-0 items-baseline gap-2 text-[13px]">
        <Link to="/inbox" search={{ issue: r.key } as never} className="shrink-0 font-semibold tabular-nums text-fg">{r.key}</Link>
        <span className="min-w-0 flex-1 truncate">{r.title}</span>
      </div>
      <span className="text-[12px] text-muted">
        {PRIORITY_LABEL[r.priority]} · {CHANNEL_LABEL[r.channel]}{r.account ? ` · ${r.account.name}${r.account.tier ? ` (${r.account.tier})` : ""}` : ""} · {STATUS_LABEL[r.status_category]}
      </span>
      <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
        {r.outcomes.map((o) => {
          const when = o.outcome === "missed" && o.due_at ? `was due ${formatInZone(zone, Date.parse(o.due_at))}`
            : o.outcome === "running" && o.due_at ? `due ${formatInZone(zone, Date.parse(o.due_at))}`
            : o.outcome === "met" && o.finished_at ? `${formatInZone(zone, Date.parse(o.finished_at))}` : "";
          return (
            <li key={o.metric} className={`inline-flex rounded-full border px-2 py-px text-[12px] font-medium ${OUTCOME_TONE[o.outcome]}`}
              title={o.timers > 1 ? `${o.timers} clocks, ${o.missed} missed` : undefined}>
              {METRIC_LABEL[o.metric]}: {OUTCOME_LABEL[o.outcome]}{o.timers > 1 && o.missed ? ` (${o.missed} of ${o.timers})` : ""}{when ? ` · ${when}` : ""}
            </li>
          );
        })}
      </ul>
    </li>
  );
}
