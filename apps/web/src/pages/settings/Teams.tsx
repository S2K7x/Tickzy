import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, errorMessage, type Member } from "../../lib/api.ts";
import { assignable, useMembers } from "../../lib/members.ts";
import { useCurrentWorkspace, useSession } from "../../lib/session.ts";
import { teamsKey, useTeams, type AssignmentStrategy, type Team } from "../../lib/taxonomy.ts";
import { btn, card, input } from "../../components/ui.ts";

export const STRATEGY_LABEL: Record<AssignmentStrategy, string> = { manual: "Manual", round_robin: "Round-robin" };
/** People who signed in by email link may have no name yet: show their email instead. */
const who = (m: Member) => m.name || m.email;
const STRATEGY_HELP: Record<AssignmentStrategy, string> = {
  manual: "Issues routed to this team stay unassigned until someone takes them.",
  round_robin: "Issues routed to this team without an assignee go to its members in turn.",
};

/**
 * Settings › Teams (T-404a, FR-3.4, ux-spec §3 Settings: members, assignment strategy; ADR-050). Admins create,
 * rename and archive teams, choose their members (active admins and agents) and the assignment strategy.
 */
export function TeamsPage() {
  const session = useSession();
  const { current } = useCurrentWorkspace(session.data);
  const wsId = current?.workspace_id ?? null;
  const isAdmin = current?.role === "admin";
  const teams = useTeams(wsId);
  const members = useMembers(isAdmin ? wsId : null);
  const [creating, setCreating] = useState(false);

  if (current && !isAdmin) {
    return (
      <div className="flex flex-col gap-2">
        <h2 className="m-0 text-lg font-semibold">Teams</h2>
        <p className="m-0 text-sm text-muted">Only admins can change teams.</p>
      </div>
    );
  }
  const people = members.data?.data ?? [];
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 className="m-0 text-lg font-semibold">Teams</h2>
          <p className="m-0 text-sm text-muted">
            Group the people who handle the same kind of issues. A round-robin team assigns each issue routed to it to the next member in turn.
          </p>
        </div>
        {!creating && <button type="button" className={`${btn.primary} ${btn.md}`} onClick={() => setCreating(true)}>New team</button>}
      </div>
      {(teams.isPending || members.isPending) && <p role="status" className="m-0 text-sm text-muted">Loading…</p>}
      {teams.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(teams.error)}</p>}
      {members.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(members.error)}</p>}
      {creating && members.data && <TeamEditor wsId={wsId} team={null} members={people} onDone={() => setCreating(false)} />}
      {teams.data && members.data && teams.data.data.length === 0 && !creating && (
        <section className={`${card} flex flex-col gap-2 p-5`}>
          <h3 className="m-0 text-[15px] font-semibold">No teams yet</h3>
          <p className="m-0 text-sm text-muted">Without teams, issues are assigned by hand.</p>
        </section>
      )}
      {teams.data && members.data && teams.data.data.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Teams">
          {teams.data.data.map((t) => <TeamRow key={t.id} wsId={wsId} team={t} members={people} />)}
        </ul>
      )}
    </div>
  );
}

function TeamRow({ wsId, team: t, members }: { wsId: string | null; team: Team; members: Member[] }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (editing) return <li><TeamEditor wsId={wsId} team={t} members={members} onDone={() => setEditing(false)} /></li>;
  const archive = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/teams/${t.id}`, { method: "PATCH", workspaceId: wsId, body: { archived: true } });
      await qc.invalidateQueries({ queryKey: teamsKey(wsId) });
    } catch (err) {
      setError(errorMessage(err));
      setConfirm(false);
    } finally {
      setBusy(false);
    }
  };
  const names = t.member_ids.map((id) => members.find((m) => m.id === id)).filter((m): m is Member => !!m);
  const inactive = names.filter((m) => m.status !== "active").length;
  return (
    <li className={`${card} flex flex-col gap-2 p-4`} aria-labelledby={`team-${t.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={`team-${t.id}`} className="m-0 min-w-0 flex-1 text-[15px] font-semibold [overflow-wrap:anywhere]">{t.name}</h3>
        <button type="button" className={`${btn.secondary} ${btn.sm}`} aria-label={`Edit ${t.name}`} onClick={() => setEditing(true)}>Edit</button>
        {confirm ? (
          <>
            <button type="button" className={`${btn.dangerSolid} ${btn.sm}`} disabled={busy} onClick={() => void archive()}>Archive team</button>
            <button type="button" className={`${btn.ghost} ${btn.sm}`} onClick={() => setConfirm(false)}>Cancel</button>
          </>
        ) : (
          <button type="button" className={`${btn.danger} ${btn.sm}`} aria-label={`Archive ${t.name}`} onClick={() => setConfirm(true)}>Archive</button>
        )}
      </div>
      <p className="m-0 text-[13px] text-muted">{STRATEGY_LABEL[t.assignment_strategy]} · {t.member_ids.length} member{t.member_ids.length === 1 ? "" : "s"}</p>
      <p className="m-0 text-sm [overflow-wrap:anywhere]">{names.length ? names.map(who).join(", ") : "No members yet"}</p>
      {inactive > 0 && <p className="m-0 text-[13px] text-muted">{inactive} deactivated member{inactive === 1 ? " is" : "s are"} skipped when assigning.</p>}
      {t.assignment_strategy === "round_robin" && t.member_ids.length === 0 && (
        <p className="m-0 text-[13px] text-muted">Add members, or issues routed to this team stay unassigned.</p>
      )}
      {confirm && <p className="m-0 text-[13px] text-muted">Archived teams can't be chosen for issues. Issues already on the team keep it.</p>}
      <div aria-live="polite" className="empty:hidden">{error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}</div>
    </li>
  );
}

function TeamEditor({ wsId, team, members, onDone }: { wsId: string | null; team: Team | null; members: Member[]; onDone: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(team?.name ?? "");
  const [strategy, setStrategy] = useState<AssignmentStrategy>(team?.assignment_strategy ?? "manual");
  const [chosen, setChosen] = useState<string[]>(team?.member_ids ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only active admins and agents can be added (server rule); members already on the team stay listed so they can be removed.
  const options = members.filter((m) => assignable([m]).length > 0 || chosen.includes(m.id));
  const heading = team ? `Edit ${team.name}` : "New team";
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) { setError("Give the team a name."); return; }
    setBusy(true);
    setError(null);
    try {
      // Keep only people who may still be members; a deactivated member is dropped when the team is saved.
      const member_ids = chosen.filter((id) => assignable(members).some((m) => m.id === id));
      const body = { name: name.trim(), assignment_strategy: strategy, member_ids };
      if (team) await api(`/v1/teams/${team.id}`, { method: "PATCH", workspaceId: wsId, body });
      else await api("/v1/teams", { method: "POST", workspaceId: wsId, body });
      await qc.invalidateQueries({ queryKey: teamsKey(wsId) });
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const toggle = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
  return (
    <form className={`${card} flex flex-col gap-4 p-4`} aria-label={heading} onSubmit={(e) => void save(e)}>
      <h3 className="m-0 text-[15px] font-semibold [overflow-wrap:anywhere]">{heading}</h3>
      <label className="flex flex-col gap-1 text-sm font-medium">
        Name
        <input className={input} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} autoFocus />
      </label>
      <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
        <legend className="mb-1 p-0 text-sm font-medium">Assignment</legend>
        {(["manual", "round_robin"] as const).map((s) => (
          <label key={s} className="flex items-start gap-2 text-sm">
            <input type="radio" name="strategy" className="mt-1" checked={strategy === s} onChange={() => setStrategy(s)} />
            <span className="flex flex-col"><span className="font-medium">{STRATEGY_LABEL[s]}</span><span className="text-[13px] text-muted">{STRATEGY_HELP[s]}</span></span>
          </label>
        ))}
      </fieldset>
      <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
        <legend className="mb-1 p-0 text-sm font-medium">Members</legend>
        {options.length === 0 && <p className="m-0 text-[13px] text-muted">Nobody can be added yet: teams are made of active admins and agents.</p>}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {options.map((m) => (
            <label key={m.id} className="flex min-w-0 items-center gap-2 text-sm">
              <input type="checkbox" checked={chosen.includes(m.id)} onChange={() => toggle(m.id)} />
              <span className="min-w-0 [overflow-wrap:anywhere]">{who(m)}{m.status !== "active" ? " (deactivated)" : ""}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div aria-live="polite" className="empty:hidden">{error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}</div>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={`${btn.primary} ${btn.md}`} disabled={busy}>{team ? "Save team" : "Create team"}</button>
        <button type="button" className={`${btn.ghost} ${btn.md}`} onClick={onDone}>Cancel</button>
      </div>
    </form>
  );
}
