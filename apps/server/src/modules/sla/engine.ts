import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { isOpen, newId, type StatusCategory } from "@tickzy/shared";
import {
  addBusinessMs, applySlaEvent, cancelTimer, isFinished, correctResponseTimers, mergeTimers, recalendarTimer, startTimer, SLA_METRICS,
  type BusinessSchedule, type Calendar, type RemainingMessages, type SlaEvent, type SlaIssueState, type SlaMetric, type SlaPolicyTargets, type SlaTimer,
} from "@tickzy/shared/sla";
import { schema, type Tx } from "@tickzy/db";

/**
 * SLA persistence (T-402a, ADR-046): the pure engine (@tickzy/shared/sla, ADR-045) applied to stored timers inside
 * the SAME transaction as the issue change that causes it — so timers never lag behind the issue and events are
 * applied in order. Every write path for issues goes through issues/domain.ts, which calls these functions.
 */
type Policy = typeof schema.slaPolicies.$inferSelect;
type TargetRow = typeof schema.slaTargets.$inferSelect;
type IssueRow = typeof schema.issues.$inferSelect;

const ms = (d: Date | null): number | null => (d ? d.getTime() : null);
const date = (n: number | null): Date | null => (n === null ? null : new Date(n));

function toTimer(r: TargetRow): SlaTimer {
  return { metric: r.metric, state: r.state, targetMs: r.targetMs, startedAt: r.startedAt.getTime(), consumedMs: r.consumedMs, resumedAt: ms(r.resumedAt), dueAt: ms(r.dueAt), finishedAt: ms(r.finishedAt) };
}

/** Schedules by id (archived ones too: a running timer keeps counting in them). */
export async function loadSchedules(tx: Tx, ids: readonly string[]): Promise<Map<string, BusinessSchedule>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const rows = await tx.select({ id: schema.businessSchedules.id, definition: schema.businessSchedules.definition }).from(schema.businessSchedules).where(inArray(schema.businessSchedules.id, unique));
  return new Map(rows.map((r) => [r.id, r.definition]));
}
export const calendarOf = (ids: readonly string[], schedules: Map<string, BusinessSchedule>): Calendar =>
  ids.map((id) => schedules.get(id)).filter((s): s is BusinessSchedule => !!s);

/** When the warning is due: once `warnPercent` of the target is consumed (null unless running with a deadline). */
export function warnAtFor(t: SlaTimer, calendar: Calendar, warnPercent: number): number | null {
  if (t.state !== "running" || t.dueAt === null || t.resumedAt === null) return null;
  const threshold = Math.floor((t.targetMs * warnPercent) / 100);
  if (t.consumedMs >= threshold) return t.resumedAt;
  return addBusinessMs(calendar, t.resumedAt, threshold - t.consumedMs);
}

/** The first enabled policy (by position) whose conditions all match the issue. */
export async function matchPolicy(tx: Tx, issue: Pick<IssueRow, "priority" | "channelKind" | "accountId">): Promise<Policy | null> {
  const policies = await tx.select().from(schema.slaPolicies)
    .where(and(eq(schema.slaPolicies.enabled, true), sql`${schema.slaPolicies.archivedAt} IS NULL`))
    .orderBy(asc(schema.slaPolicies.position), asc(schema.slaPolicies.id));
  if (!policies.length) return null;
  let tier: string | null = null;
  if (issue.accountId && policies.some((p) => p.conditions.tier?.length)) {
    const [a] = await tx.select({ tier: schema.accounts.tier }).from(schema.accounts).where(eq(schema.accounts.id, issue.accountId));
    tier = a?.tier ?? null;
  }
  return policies.find((p) => policyMatches(p.conditions, issue, tier)) ?? null;
}

/** Whether an issue meets a policy's conditions: every present list must contain the issue's value (no list = any). */
export function policyMatches(c: Policy["conditions"], issue: Pick<IssueRow, "priority" | "channelKind" | "accountId">, tier: string | null): boolean {
  if (c.priority?.length && !c.priority.includes(issue.priority)) return false;
  if (c.channel?.length && !c.channel.includes(issue.channelKind)) return false;
  if (c.tier?.length && !(tier && c.tier.includes(tier))) return false;
  if (c.account_ids?.length && !(issue.accountId && c.account_ids.includes(issue.accountId))) return false;
  return true;
}

interface Loaded { policy: Policy; rows: TargetRow[]; schedules: Map<string, BusinessSchedule> }

async function load(tx: Tx, issueId: string, policyId: string): Promise<Loaded | null> {
  const [policy] = await tx.select().from(schema.slaPolicies).where(eq(schema.slaPolicies.id, policyId));
  if (!policy) return null;
  const rows = await tx.select().from(schema.slaTargets).where(eq(schema.slaTargets.issueId, issueId))
    .orderBy(asc(schema.slaTargets.createdAt), asc(schema.slaTargets.id)).for("update");
  const ids = [...Object.values(policy.targets).flatMap((t) => t?.schedule_ids ?? []), ...rows.flatMap((r) => r.scheduleIds)];
  return { policy, rows, schedules: await loadSchedules(tx, ids) };
}

const engineTargets = (l: Loaded): SlaPolicyTargets => ({
  targets: Object.fromEntries(SLA_METRICS.flatMap((m) => {
    const t = l.policy.targets[m];
    return t ? [[m, { minutes: t.minutes, calendar: calendarOf(t.schedule_ids, l.schedules) }]] : [];
  })) as SlaPolicyTargets["targets"],
  pauseResolutionIn: l.policy.pauseResolutionIn,
  timerCalendar: (i) => (l.rows[i] ? calendarOf(l.rows[i].scheduleIds, l.schedules) : undefined),
});

/** Writes the engine's result: changed rows are updated, new timers inserted; breaches are announced. */
async function persist(tx: Tx, workspaceId: string, issueId: string, l: Loaded, timers: readonly SlaTimer[], now: Date): Promise<void> {
  const breached: { id: string; metric: SlaMetric; dueAt: number | null }[] = [];
  for (let i = 0; i < timers.length; i++) {
    const t = timers[i]!;
    const row = l.rows[i];
    const scheduleIds = row ? row.scheduleIds : (l.policy.targets[t.metric]?.schedule_ids ?? []);
    const warnAt = warnAtFor(t, calendarOf(scheduleIds, l.schedules), l.policy.warnPercent);
    const values = { state: t.state, consumedMs: t.consumedMs, resumedAt: date(t.resumedAt), dueAt: date(t.dueAt), warnAt: date(warnAt), finishedAt: date(t.finishedAt) };
    if (row) {
      const before = toTimer(row);
      if (JSON.stringify(before) === JSON.stringify(t) && ms(row.warnAt) === warnAt) continue;
      await tx.update(schema.slaTargets).set({ ...values, updatedAt: now }).where(eq(schema.slaTargets.id, row.id));
      if (t.state === "breached" && row.state !== "breached") breached.push({ id: row.id, metric: t.metric, dueAt: t.finishedAt });
    } else {
      const id = newId("slaTarget");
      await tx.insert(schema.slaTargets).values({ id, workspaceId, issueId, policyId: l.policy.id, metric: t.metric, targetMs: t.targetMs, scheduleIds, startedAt: new Date(t.startedAt), ...values });
      if (t.state === "breached") breached.push({ id, metric: t.metric, dueAt: t.finishedAt });
    }
  }
  for (const b of breached) await announce(tx, workspaceId, issueId, "sla.breached", b.id, b.metric, b.dueAt);
}

/** Outbox + timeline entry for a warning or breach (each happens once per timer). */
export async function announce(tx: Tx, workspaceId: string, issueId: string, type: "sla.warning" | "sla.breached", targetId: string, metric: SlaMetric, dueAt: number | null): Promise<void> {
  const due = dueAt === null ? null : new Date(dueAt).toISOString();
  await tx.insert(schema.issueEvents).values({ workspaceId, issueId, type, actorType: "system", actorId: null, data: { metric, due_at: due, target_id: targetId } });
  await tx.insert(schema.outbox).values({ workspaceId, type, payload: { issue_id: issueId, target_id: targetId, metric, due_at: due } });
  await tx.insert(schema.outbox).values({ workspaceId, type: "issue.updated", payload: { issue_id: issueId, fields: ["sla"] } });
}

/**
 * Applies issue events to its timers. `before` is the issue as it was before these events (status, whether the team
 * had replied); events are in time order.
 */
export async function applySlaEvents(tx: Tx, workspaceId: string, before: Pick<IssueRow, "id" | "slaPolicyId" | "statusCategory" | "firstResponseAt">, events: readonly SlaEvent[]): Promise<void> {
  if (!before.slaPolicyId || !events.length) return;
  const l = await load(tx, before.id, before.slaPolicyId);
  if (!l) return;
  const policy = engineTargets(l);
  let state: SlaIssueState = { timers: l.rows.map(toTimer), teamReplied: before.firstResponseAt !== null && before.firstResponseAt.getTime() <= events[0]!.at, status: before.statusCategory };
  for (const e of events) state = applySlaEvent(state, e, policy);
  await persist(tx, workspaceId, before.id, l, state.timers, new Date());
}

/** A new issue: match a policy and start its timers. */
export async function startSlaForNewIssue(tx: Tx, workspaceId: string, issue: IssueRow): Promise<void> {
  const policy = await matchPolicy(tx, issue);
  if (!policy) return;
  await tx.update(schema.issues).set({ slaPolicyId: policy.id }).where(eq(schema.issues.id, issue.id));
  await applySlaEvents(tx, workspaceId, { ...issue, slaPolicyId: policy.id, firstResponseAt: null }, [{ type: "issue_created", at: issue.createdAt.getTime(), status: issue.statusCategory }]);
}

/**
 * The issue's priority, channel or account changed: the matching policy may change. Running timers keep the amount
 * they started with (ADR-011); timers of metrics the new policy does not track are canceled; first response and
 * resolution start now if the new policy tracks them, the issue is open and they never ran.
 */
export async function rematchSla(tx: Tx, workspaceId: string, issue: IssueRow, at: Date): Promise<void> {
  const next = await matchPolicy(tx, issue);
  if ((next?.id ?? null) === issue.slaPolicyId) return;
  await tx.update(schema.issues).set({ slaPolicyId: next?.id ?? null }).where(eq(schema.issues.id, issue.id));
  const rows = await tx.select().from(schema.slaTargets).where(eq(schema.slaTargets.issueId, issue.id)).orderBy(asc(schema.slaTargets.createdAt), asc(schema.slaTargets.id)).for("update");
  const schedules = await loadSchedules(tx, [...rows.flatMap((r) => r.scheduleIds), ...Object.values(next?.targets ?? {}).flatMap((t) => t?.schedule_ids ?? [])]);
  const now = at.getTime();
  for (const r of rows) {
    if (isFinished(toTimer(r)) || next?.targets[r.metric]) continue;
    const t = cancelTimer(toTimer(r), now, calendarOf(r.scheduleIds, schedules));
    await tx.update(schema.slaTargets).set({ state: t.state, consumedMs: t.consumedMs, resumedAt: null, dueAt: null, warnAt: null, finishedAt: date(t.finishedAt), updatedAt: at }).where(eq(schema.slaTargets.id, r.id));
    if (t.state === "breached") await announce(tx, workspaceId, issue.id, "sla.breached", r.id, r.metric, t.finishedAt);
  }
  if (!next || !isOpen(issue.statusCategory)) return;
  const starts: SlaMetric[] = [];
  if (!issue.firstResponseAt && !rows.some((r) => r.metric === "first_response")) starts.push("first_response");
  if (!rows.some((r) => r.metric === "resolution")) starts.push("resolution");
  for (const m of starts) {
    const spec = next.targets[m];
    if (!spec) continue;
    const calendar = calendarOf(spec.schedule_ids, schedules);
    let t = startTimer(m, spec.minutes * 60_000, now, calendar);
    if (m === "resolution" && (next.pauseResolutionIn as readonly StatusCategory[]).includes(issue.statusCategory)) t = { ...t, state: "paused", resumedAt: null, dueAt: null };
    await tx.insert(schema.slaTargets).values({ id: newId("slaTarget"), workspaceId, issueId: issue.id, policyId: next.id, metric: m, targetMs: t.targetMs, scheduleIds: spec.schedule_ids,
      startedAt: at, state: t.state, consumedMs: 0, resumedAt: date(t.resumedAt), dueAt: date(t.dueAt), warnAt: date(warnAtFor(t, calendar, next.warnPercent)) });
  }
}

/**
 * A schedule's hours changed at `at`: running timers that count in it keep the time counted so far (under the old
 * hours) and get a new deadline under the new hours (ADR-011). Paused timers pick up the new hours when they resume.
 */
export async function recalendarSla(tx: Tx, workspaceId: string, scheduleId: string, oldDefinition: BusinessSchedule, at: Date): Promise<number> {
  const rows = await tx.select().from(schema.slaTargets)
    .where(and(eq(schema.slaTargets.state, "running"), sql`${schema.slaTargets.scheduleIds} @> ARRAY[${scheduleId}]::text[]`)).for("update");
  if (!rows.length) return 0;
  const current = await loadSchedules(tx, rows.flatMap((r) => r.scheduleIds));
  const old = new Map(current).set(scheduleId, oldDefinition);
  const policies = new Map((await tx.select({ id: schema.slaPolicies.id, warnPercent: schema.slaPolicies.warnPercent }).from(schema.slaPolicies)
    .where(inArray(schema.slaPolicies.id, [...new Set(rows.map((r) => r.policyId))]))).map((p) => [p.id, p.warnPercent]));
  for (const r of rows) {
    const newCal = calendarOf(r.scheduleIds, current);
    const t = recalendarTimer(toTimer(r), at.getTime(), calendarOf(r.scheduleIds, old), newCal);
    await tx.update(schema.slaTargets).set({ state: t.state, consumedMs: t.consumedMs, resumedAt: date(t.resumedAt), dueAt: date(t.dueAt),
      warnAt: date(warnAtFor(t, newCal, policies.get(r.policyId) ?? 80)), finishedAt: date(t.finishedAt), updatedAt: at }).where(eq(schema.slaTargets.id, r.id));
    if (t.state === "breached") await announce(tx, workspaceId, r.issueId, "sla.breached", r.id, r.metric, t.finishedAt);
  }
  return rows.length;
}

/** Messages left this issue (split, ADR-054): its response timers no longer count the replies that moved away. */
export async function correctSlaAfterMove(tx: Tx, workspaceId: string, issue: Pick<IssueRow, "id" | "slaPolicyId">, left: RemainingMessages, at: Date): Promise<void> {
  if (!issue.slaPolicyId) return;
  const l = await load(tx, issue.id, issue.slaPolicyId);
  if (!l?.rows.length) return;
  const before = l.rows.map(toTimer);
  const calendars = l.rows.map((r) => calendarOf(r.scheduleIds, l.schedules));
  const after = correctResponseTimers(before, left, at.getTime(), (i) => calendars[i]!);
  const changed = after.map((t, i) => ({ t, row: l.rows[i]!, calendar: calendars[i]! })).filter(({ t }, i) => JSON.stringify(t) !== JSON.stringify(before[i]));
  // Finished ones first: only one timer per metric may be open at any moment (sla_targets_one_open).
  changed.sort((a, b) => Number(isFinished(b.t)) - Number(isFinished(a.t)));
  for (const { t, row, calendar } of changed) {
    await tx.update(schema.slaTargets).set({ state: t.state, startedAt: new Date(t.startedAt), consumedMs: t.consumedMs, resumedAt: date(t.resumedAt), dueAt: date(t.dueAt),
      warnAt: date(warnAtFor(t, calendar, l.policy.warnPercent)), finishedAt: date(t.finishedAt), updatedAt: at }).where(eq(schema.slaTargets.id, row.id));
    if (t.state === "breached" && row.state !== "breached") await announce(tx, workspaceId, issue.id, "sla.breached", row.id, t.metric, t.finishedAt);
  }
}

/**
 * `merged` was merged into `kept` (ADR-055): clocks still owed move to the kept issue, the rest are canceled. Both issues
 * as they were before the merge; `now` = the kept issue after it (policy and status may have changed).
 */
export async function mergeSla(tx: Tx, workspaceId: string, kept: IssueRow, merged: IssueRow, now: Pick<IssueRow, "slaPolicyId" | "statusCategory">, at: Date): Promise<void> {
  const rows = await tx.select().from(schema.slaTargets).where(inArray(schema.slaTargets.issueId, [kept.id, merged.id]))
    .orderBy(asc(schema.slaTargets.createdAt), asc(schema.slaTargets.id)).for("update");
  if (!rows.length) return;
  const [policy] = now.slaPolicyId ? await tx.select().from(schema.slaPolicies).where(eq(schema.slaPolicies.id, now.slaPolicyId)) : [];
  const schedules = await loadSchedules(tx, rows.flatMap((r) => r.scheduleIds));
  const side = (issue: IssueRow) => {
    const own = rows.filter((r) => r.issueId === issue.id);
    return { rows: own, timers: own.map(toTimer), calendarFor: (i: number) => calendarOf(own[i]!.scheduleIds, schedules), status: issue.statusCategory, firstResponseAt: issue.firstResponseAt };
  };
  const [k, m] = [side(kept), side(merged)];
  const plan = mergeTimers(k, m, { tracks: (metric) => !!policy?.targets[metric], resolutionPaused: !!policy && (policy.pauseResolutionIn as readonly StatusCategory[]).includes(now.statusCategory) }, at.getTime());
  const write = async (row: TargetRow, t: SlaTimer, calendar: Calendar, moved: boolean) => {
    if (!moved && JSON.stringify(t) === JSON.stringify(toTimer(row))) return;
    const issueId = moved ? kept.id : row.issueId;
    await tx.update(schema.slaTargets).set({ issueId, metric: t.metric, state: t.state, consumedMs: t.consumedMs, resumedAt: date(t.resumedAt), dueAt: date(t.dueAt),
      warnAt: date(warnAtFor(t, calendar, policy?.warnPercent ?? 80)), finishedAt: date(t.finishedAt), updatedAt: at,
      // The latest timer of a metric is the one that counts: a moved one is newer than the kept issue's own.
      ...(moved ? { createdAt: sql`clock_timestamp()` } : {}) }).where(eq(schema.slaTargets.id, row.id));
    if (t.state === "breached" && row.state !== "breached") await announce(tx, workspaceId, issueId, "sla.breached", row.id, t.metric, t.finishedAt);
  };
  // Canceled ones first: only one timer per metric may be open on an issue (sla_targets_one_open).
  for (const [i, row] of k.rows.entries()) await write(row, plan.kept[i]!, k.calendarFor(i), false);
  for (const [i, row] of m.rows.entries()) await write(row, plan.merged[i]!, m.calendarFor(i), plan.moved.includes(i));
}

/** The issue's timers for the API: the latest timer of each metric. */
export interface SlaDto { metric: SlaMetric; state: SlaTimer["state"]; due_at: string | null; warn_at: string | null; warned: boolean; started_at: string; finished_at: string | null; target_minutes: number; consumed_ms: number }
export async function slaForIssues(tx: Tx, issueIds: readonly string[]): Promise<Map<string, SlaDto[]>> {
  const out = new Map<string, SlaDto[]>();
  if (!issueIds.length) return out;
  const rows = await tx.select().from(schema.slaTargets).where(inArray(schema.slaTargets.issueId, [...issueIds]))
    .orderBy(asc(schema.slaTargets.createdAt), asc(schema.slaTargets.id));
  const latest = new Map<string, TargetRow>();
  for (const r of rows) latest.set(`${r.issueId}:${r.metric}`, r);
  for (const r of latest.values()) {
    const list = out.get(r.issueId) ?? [];
    list.push({ metric: r.metric, state: r.state, due_at: r.dueAt?.toISOString() ?? null, warn_at: r.warnAt?.toISOString() ?? null, warned: r.warnedAt !== null, started_at: r.startedAt.toISOString(),
      finished_at: r.finishedAt?.toISOString() ?? null, target_minutes: Math.round(r.targetMs / 60_000), consumed_ms: r.consumedMs });
    out.set(r.issueId, list);
  }
  for (const list of out.values()) list.sort((a, b) => SLA_METRICS.indexOf(a.metric) - SLA_METRICS.indexOf(b.metric));
  return out;
}

/**
 * The Breaching view (T-402b): an open issue whose latest timer of some metric is running and at risk (warned, or past
 * due before the checker ran) or breached and still outstanding. The same rule as `breachOutstanding`/`slaUrgency` in
 * @tickzy/shared/sla, which the inbox pills use. `now` is the database clock.
 */
export const breachingCondition = (): SQL => sql`${schema.issues.statusCategory} IN ('triage','waiting_on_us','waiting_on_customer','blocked') AND EXISTS (
  SELECT 1 FROM sla_targets t WHERE t.issue_id = ${schema.issues.id}
    AND NOT EXISTS (SELECT 1 FROM sla_targets l WHERE l.issue_id = t.issue_id AND l.metric = t.metric AND (l.created_at, l.id) > (t.created_at, t.id))
    AND ((t.state = 'running' AND (t.warned_at IS NOT NULL OR t.due_at <= now()))
      OR (t.state = 'breached' AND CASE t.metric
            WHEN 'first_response' THEN ${schema.issues.firstResponseAt} IS NULL
            WHEN 'next_response' THEN ${schema.issues.statusCategory} IN ('triage','waiting_on_us')
            WHEN 'follow_up' THEN ${schema.issues.statusCategory} = 'blocked'
            ELSE true END)))`;

/** SLA-due sort key: the earliest deadline of the issue's running targets; 'infinity' when none runs. */
export const NEXT_DUE = sql<string>`coalesce((SELECT min(t.due_at) FROM sla_targets t WHERE t.issue_id = ${schema.issues.id} AND t.state = 'running'), 'infinity'::timestamptz)`;
