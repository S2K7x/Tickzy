import { z } from "zod";
import type { StatusCategory } from "./lifecycle.ts";

/**
 * SLA engine (T-401, ADR-011, ADR-045) — pure functions, no clock, no I/O. Instants are epoch milliseconds.
 *
 *  1. Business calendars: a schedule is a time zone, weekly opening hours and dated overrides (holidays). A target may
 *     use several schedules; time counts while ANY of them is open. No schedule = calendar time (24/7).
 *  2. Timers: the amount of time is fixed when the clock starts; the calendar decides when it runs; time already
 *     counted stays counted; the remaining time follows the CURRENT hours (editing hours moves running deadlines);
 *     finished timers (achieved, breached, canceled) are final.
 *  3. The issue reducer: which events start, pause, achieve or cancel the four targets.
 */

// ── Schedules ────────────────────────────────────────────────────────────────────────────────────────────────────
export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const toMinutes = (t: string): number => (t === "24:00" ? 1440 : Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)));

export const openingIntervalSchema = z.object({
  start: z.string().regex(TIME, "HH:MM"),
  end: z.string().regex(TIME, "HH:MM").or(z.literal("24:00")),
}).strict().refine((i) => toMinutes(i.start) < toMinutes(i.end), { message: "start must be before end (split overnight hours at midnight)" });
export type OpeningInterval = z.infer<typeof openingIntervalSchema>;

const dayHours = z.array(openingIntervalSchema).max(8);

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const DATE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const isRealDate = (d: string): boolean => {
  const [y, m, day] = d.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, day));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === day;
};

export const businessScheduleSchema = z.object({
  timezone: z.string().min(1).max(64).refine(isValidTimeZone, "unknown time zone"),
  weekly: z.object(Object.fromEntries(WEEKDAYS.map((d) => [d, dayHours])) as Record<Weekday, typeof dayHours>).strict(),
  /** Dated overrides in the schedule's time zone: `hours: []` = closed all day (a holiday), otherwise special hours. */
  overrides: z.array(z.object({
    date: z.string().regex(DATE).refine(isRealDate, "not a real date"),
    name: z.string().max(100).optional(),
    hours: dayHours,
  }).strict()).max(500).refine((o) => new Set(o.map((x) => x.date)).size === o.length, "one override per date"),
}).strict().refine((s) => WEEKDAYS.some((d) => s.weekly[d].length > 0), "open at least one hour a week");
export type BusinessSchedule = z.infer<typeof businessScheduleSchema>;

/** A target's calendar: the schedules it counts in (any open). Empty = 24/7. */
export type Calendar = readonly BusinessSchedule[];

// ── Time-zone arithmetic (Intl only; no tz database of our own) ────────────────────────────────────────────────
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    formatters.set(tz, f);
  }
  return f;
}

interface LocalParts { y: number; m: number; d: number; h: number; min: number; s: number }
function localParts(tz: string, at: number): LocalParts {
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(at)) if (part.type !== "literal") p[part.type] = Number(part.value);
  return { y: p.year!, m: p.month!, d: p.day!, h: p.hour!, min: p.minute!, s: p.second! };
}

/** UTC offset (ms) of `tz` at instant `at`. */
function offsetAt(tz: string, at: number): number {
  const p = localParts(tz, at);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(at / 1000) * 1000;
}

/**
 * The instant at which the wall clock in `tz` shows (y, m, d) + `minutes`. A time skipped by a DST jump maps to the
 * same distance after the jump (02:30 on a spring-forward night → 03:30); a repeated time maps to its first occurrence.
 */
export function zonedTimeToInstant(tz: string, y: number, m: number, d: number, minutes: number): number {
  const local = Date.UTC(y, m - 1, d) + minutes * 60_000;
  // The offsets in force a day before and a day after (at most one transition lies between them).
  const before = offsetAt(tz, local - DAY_MS);
  const after = offsetAt(tz, local + DAY_MS);
  const valid = [local - before, local - after].filter((t, i) => offsetAt(tz, t) === (i === 0 ? before : after));
  // Repeated time: both valid → the first occurrence. Skipped time: neither → shift by the pre-jump offset.
  return valid.length ? Math.min(...valid) : local - before;
}

// ── Open intervals ──────────────────────────────────────────────────────────────────────────────────────────────
export type Interval = readonly [start: number, end: number];

function mergeSorted(intervals: Interval[]): Interval[] {
  intervals.sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [s, e] of intervals) {
    if (e <= s) continue;
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

const DAY_MS = 86_400_000;

/** One schedule's open intervals clipped to [from, to), sorted and merged. */
export function scheduleIntervals(schedule: BusinessSchedule, from: number, to: number): Interval[] {
  if (to <= from) return [];
  const overrides = new Map(schedule.overrides.map((o) => [o.date, o.hours]));
  const first = localParts(schedule.timezone, from);
  const last = localParts(schedule.timezone, to);
  // Opening hours never cross local midnight, so the local dates of `from` and `to` bound the days to scan.
  const startDay = Date.UTC(first.y, first.m - 1, first.d);
  const endDay = Date.UTC(last.y, last.m - 1, last.d);
  const out: Interval[] = [];
  for (let day = startDay; day <= endDay; day += DAY_MS) {
    const date = new Date(day);
    const y = date.getUTCFullYear(), m = date.getUTCMonth() + 1, d = date.getUTCDate();
    const key = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const hours = overrides.get(key) ?? schedule.weekly[WEEKDAYS[(date.getUTCDay() + 6) % 7]!];
    for (const h of hours) {
      const s = Math.max(from, zonedTimeToInstant(schedule.timezone, y, m, d, toMinutes(h.start)));
      const e = Math.min(to, zonedTimeToInstant(schedule.timezone, y, m, d, toMinutes(h.end)));
      if (s < e) out.push([s, e]);
    }
  }
  return mergeSorted(out);
}

/** The calendar's open intervals in [from, to): the union of its schedules (any open); 24/7 when it has none. */
export function openIntervals(calendar: Calendar, from: number, to: number): Interval[] {
  if (to <= from) return [];
  if (calendar.length === 0) return [[from, to]];
  return mergeSorted(calendar.flatMap((s) => scheduleIntervals(s, from, to)));
}

/** Business time (ms) between two instants; 0 when `to <= from`. */
export function businessMsBetween(calendar: Calendar, from: number, to: number): number {
  return openIntervals(calendar, from, to).reduce((sum, [s, e]) => sum + (e - s), 0);
}

/** How far ahead a deadline is searched for. A calendar with no open time in this window never breaches. */
export const SLA_HORIZON_DAYS = 400;

/** The earliest instant at which `ms` of business time has elapsed since `from` (null if not within the horizon). */
export function addBusinessMs(calendar: Calendar, from: number, ms: number): number | null {
  if (ms <= 0) return from;
  if (calendar.length === 0) return from + ms;
  let left = ms;
  const horizon = from + SLA_HORIZON_DAYS * DAY_MS;
  for (let start = from; start < horizon; start += 14 * DAY_MS) {
    const end = Math.min(horizon, start + 14 * DAY_MS);
    for (const [s, e] of openIntervals(calendar, start, end)) {
      if (e - s >= left) return s + left;
      left -= e - s;
    }
  }
  return null;
}

/** Whether the calendar is open at `at`. */
export const isOpenAt = (calendar: Calendar, at: number): boolean => businessMsBetween(calendar, at, at + 1) === 1;

// ── Timers ──────────────────────────────────────────────────────────────────────────────────────────────────────
export const SLA_METRICS = ["first_response", "next_response", "follow_up", "resolution"] as const;
export type SlaMetric = (typeof SLA_METRICS)[number];
/** Lower-case names for sentences ("SLA breached · first response"); one source for the web app and emails. */
export const SLA_METRIC_LABEL: Record<string, string> = { first_response: "first response", next_response: "next response", follow_up: "follow-up", resolution: "resolution" };
export const SLA_STATES = ["running", "paused", "achieved", "breached", "canceled"] as const;
export type SlaState = (typeof SLA_STATES)[number];

export interface SlaTimer {
  metric: SlaMetric;
  state: SlaState;
  /** The amount of business time allowed, fixed when the clock starts. */
  targetMs: number;
  startedAt: number;
  /** Business time counted up to `resumedAt` (running) or in total (paused/finished). Never decreases. */
  consumedMs: number;
  /** Running: when the current running stretch began (counting from here uses the current calendar). */
  resumedAt: number | null;
  /** Running: the deadline under the current calendar (null: the calendar never opens within the horizon). */
  dueAt: number | null;
  finishedAt: number | null;
}

export const isFinished = (t: SlaTimer): boolean => t.state === "achieved" || t.state === "breached" || t.state === "canceled";

export function startTimer(metric: SlaMetric, targetMs: number, at: number, calendar: Calendar): SlaTimer {
  return { metric, state: "running", targetMs, startedAt: at, consumedMs: 0, resumedAt: at, dueAt: addBusinessMs(calendar, at, targetMs), finishedAt: null };
}

/** A running timer whose deadline is at or before `at` becomes breached (finishing at the deadline). Idempotent. */
export function settle(t: SlaTimer, at: number): SlaTimer {
  if (t.state !== "running" || t.dueAt === null || at < t.dueAt) return t;
  return { ...t, state: "breached", consumedMs: t.targetMs, resumedAt: null, dueAt: null, finishedAt: t.dueAt };
}

/** Business time consumed by `at` (including the current running stretch, counted in `calendar`). */
export function consumedAt(t: SlaTimer, at: number, calendar: Calendar): number {
  const s = settle(t, at);
  if (s.state !== "running" || s.resumedAt === null) return s.consumedMs;
  return s.consumedMs + businessMsBetween(calendar, s.resumedAt, Math.max(at, s.resumedAt));
}

/** Business time left at `at` (0 once breached; frozen while paused). */
export const remainingAt = (t: SlaTimer, at: number, calendar: Calendar): number => Math.max(0, t.targetMs - consumedAt(t, at, calendar));

/** Fold the running stretch up to `at` into `consumedMs` (used before pausing and before the calendar changes). */
function checkpoint(t: SlaTimer, at: number, calendar: Calendar): SlaTimer {
  if (t.state !== "running" || t.resumedAt === null || at <= t.resumedAt) return t;
  return { ...t, consumedMs: Math.min(t.targetMs, consumedAt(t, at, calendar)), resumedAt: at };
}

export function pauseTimer(t: SlaTimer, at: number, calendar: Calendar): SlaTimer {
  const s = checkpoint(settle(t, at), at, calendar);
  if (s.state !== "running") return s;
  return { ...s, state: "paused", resumedAt: null, dueAt: null };
}

export function resumeTimer(t: SlaTimer, at: number, calendar: Calendar): SlaTimer {
  if (t.state !== "paused") return t;
  return { ...t, state: "running", resumedAt: at, dueAt: addBusinessMs(calendar, at, t.targetMs - t.consumedMs) };
}

export function achieveTimer(t: SlaTimer, at: number, calendar: Calendar): SlaTimer {
  const s = checkpoint(settle(t, at), at, calendar);
  if (isFinished(s)) return s;
  return { ...s, state: "achieved", resumedAt: null, dueAt: null, finishedAt: at };
}

export function cancelTimer(t: SlaTimer, at: number, calendar: Calendar): SlaTimer {
  const s = checkpoint(settle(t, at), at, calendar);
  if (isFinished(s)) return s;
  return { ...s, state: "canceled", resumedAt: null, dueAt: null, finishedAt: at };
}

/**
 * The calendar changed at `at` (hours, holidays or time zone edited): time counted so far stays counted under the
 * OLD calendar; the remaining time runs under the NEW one, so the deadline moves.
 */
export function recalendarTimer(t: SlaTimer, at: number, oldCalendar: Calendar, newCalendar: Calendar): SlaTimer {
  const s = checkpoint(settle(t, at), at, oldCalendar);
  if (s.state !== "running") return s;
  const from = Math.max(at, s.resumedAt ?? at);
  return { ...s, resumedAt: from, dueAt: addBusinessMs(newCalendar, from, s.targetMs - s.consumedMs) };
}

// ── Issue reducer ───────────────────────────────────────────────────────────────────────────────────────────────
/** What the matched policy asks for: business minutes per metric (absent = not tracked) and when resolution pauses. */
export interface SlaPolicyTargets {
  targets: Partial<Record<SlaMetric, { minutes: number; calendar: Calendar }>>;
  /** Status categories in which the resolution timer pauses (response timers never pause). */
  pauseResolutionIn: readonly StatusCategory[];
  /** The calendar an EXISTING timer (by index in the state) counts in, when it differs from the metric's current one
   * (a timer keeps the schedules it started with). Defaults to the metric's calendar. */
  timerCalendar?: (index: number) => Calendar | undefined;
}

export type SlaEvent =
  /** The issue opened (its opening customer message is part of this event, not a separate customer_message). */
  | { type: "issue_created"; at: number; status: StatusCategory }
  | { type: "customer_message"; at: number }
  /** A public reply by the team (internal notes are not replies and are not events here). */
  | { type: "team_reply"; at: number }
  | { type: "status_changed"; at: number; from: StatusCategory; to: StatusCategory };

/** An issue's SLA state: its timers (finished ones kept as history), whether the team has replied publicly yet, and
 * the issue's status category (null before issue_created). */
export interface SlaIssueState { timers: SlaTimer[]; teamReplied: boolean; status: StatusCategory | null }
export const EMPTY_SLA_STATE: SlaIssueState = { timers: [], teamReplied: false, status: null };

/** The newest timer of a metric that is not finished. */
const active = (timers: readonly SlaTimer[], metric: SlaMetric): number => {
  for (let i = timers.length - 1; i >= 0; i--) if (timers[i]!.metric === metric && !isFinished(timers[i]!)) return i;
  return -1;
};

/**
 * Apply one issue event to its timers (old timers are kept as history; at most one unfinished timer per metric):
 *  - first_response: starts with the issue; achieved by the first public team reply; canceled when the issue ends
 *    (resolved/closed/ignored) unanswered.
 *  - next_response: starts at a customer message once the team has replied publicly and none is running;
 *    achieved by the next public team reply; canceled when the issue ends.
 *  - follow_up (the team owes an update): runs while the issue is `blocked` — starts on entering blocked and again
 *    after each public team reply while blocked; achieved by a public team reply; canceled by a customer message
 *    (next_response takes over; the team's next reply while still blocked starts a new one) or by leaving blocked.
 *  - resolution: starts with the issue; pauses in `pauseResolutionIn`; achieved on resolved/closed; canceled on
 *    ignored. Final once finished (a reopened issue is tracked by next_response, not a new resolution timer).
 * Every timer is first settled at the event time, so a deadline that passed before the event is a breach.
 */
export function applySlaEvent(state: SlaIssueState, event: SlaEvent, policy: SlaPolicyTargets): SlaIssueState {
  const at = event.at;
  const out = state.timers.map((t) => settle(t, at));
  let teamReplied = state.teamReplied;
  let status = state.status;
  const cal = (m: SlaMetric): Calendar => policy.targets[m]?.calendar ?? [];
  const start = (m: SlaMetric): void => {
    const spec = policy.targets[m];
    if (spec && active(out, m) < 0) out.push(startTimer(m, spec.minutes * 60_000, at, spec.calendar));
  };
  const update = (m: SlaMetric, f: (t: SlaTimer, at: number, c: Calendar) => SlaTimer): void => {
    const i = active(out, m);
    if (i >= 0) out[i] = f(out[i]!, at, (i < state.timers.length ? policy.timerCalendar?.(i) : undefined) ?? cal(m));
  };

  switch (event.type) {
    case "issue_created": {
      status = event.status;
      if (event.status === "ignored" || event.status === "resolved" || event.status === "closed") break;
      start("first_response");
      start("resolution");
      if (policy.pauseResolutionIn.includes(event.status)) update("resolution", pauseTimer);
      if (event.status === "blocked") start("follow_up");
      break;
    }
    case "customer_message": {
      update("follow_up", cancelTimer);
      if (teamReplied) start("next_response");
      break;
    }
    case "team_reply": {
      teamReplied = true;
      update("first_response", achieveTimer);
      update("next_response", achieveTimer);
      update("follow_up", achieveTimer);
      if (status === "blocked") start("follow_up"); // still blocked: the next update is owed from now
      break;
    }
    case "status_changed": {
      const { from, to } = event;
      status = to;
      if (to === "ignored") {
        for (const m of SLA_METRICS) update(m, cancelTimer);
        break;
      }
      if (to === "resolved" || to === "closed") {
        update("first_response", cancelTimer);
        update("next_response", cancelTimer);
        update("follow_up", cancelTimer);
        update("resolution", achieveTimer);
        break;
      }
      if (policy.pauseResolutionIn.includes(to)) update("resolution", pauseTimer);
      else update("resolution", resumeTimer);
      if (to === "blocked" && from !== "blocked") start("follow_up");
      if (from === "blocked" && to !== "blocked") update("follow_up", cancelTimer);
      break;
    }
  }
  return { timers: out, teamReplied, status };
}

/** Replay a whole issue timeline (events in time order) — the deterministic recompute of ADR-011. */
export function replaySla(events: readonly SlaEvent[], policy: SlaPolicyTargets): SlaIssueState {
  return events.reduce<SlaIssueState>((state, e) => applySlaEvent(state, e, policy), EMPTY_SLA_STATE);
}

/** What is left on an issue after messages moved to another one (T-305b-2c, ADR-054); times in ascending order. */
export interface RemainingMessages { customerAt: readonly number[]; teamAt: readonly number[]; movedTeamAt: readonly number[] }

/**
 * Response timers after some messages left the issue. A public reply that moved away did not answer this customer:
 *  - a first/next response timer met by a moved reply is counted again from its start (next response: from the first
 *    remaining customer message since then) and is met — or missed — by the first remaining reply after it, else runs;
 *  - an open next response nobody here is waiting for is canceled, and so is every open one when no reply remains
 *    (first response covers that wait) or when an earlier one was reopened (at most one open timer per metric).
 * Everything else — breaches included — stays as recorded. Pure; returns the same number of timers in the same order.
 */
export function correctResponseTimers(timers: readonly SlaTimer[], left: RemainingMessages, now: number, calendarFor: (index: number) => Calendar): SlaTimer[] {
  let reopened = false; // an earlier next_response runs again
  return timers.map((t, i) => {
    if (t.metric !== "first_response" && t.metric !== "next_response") return t;
    const calendar = calendarFor(i);
    if (t.state === "achieved" && t.finishedAt !== null && left.movedTeamAt.includes(t.finishedAt)) {
      const from = t.metric === "first_response" ? t.startedAt : left.customerAt.find((c) => c >= t.startedAt);
      if (from === undefined || (t.metric === "next_response" && !left.teamAt.some((r) => r < from))) return t;
      const again = startTimer(t.metric, t.targetMs, from, calendar);
      const reply = left.teamAt.find((r) => r >= from);
      if (reply !== undefined) return achieveTimer(again, reply, calendar);
      if (t.metric === "next_response") {
        if (reopened) return { ...t, state: "canceled" }; // the reopened one already covers this wait
        reopened = true;
      }
      return again;
    }
    if (t.metric === "next_response" && !isFinished(t)) {
      const lastReply = left.teamAt.at(-1);
      const waiting = lastReply !== undefined && left.customerAt.some((c) => c >= lastReply);
      if (!waiting || reopened) return cancelTimer(t, now, calendar);
    }
    return t;
  });
}

/** One issue of a merge, as it was before it: its timers (oldest first) with the calendar each counts in. */
export interface MergeSide { timers: readonly SlaTimer[]; calendarFor: (index: number) => Calendar; status: StatusCategory; firstResponseAt: Date | null }
/** What the kept issue's policy says after the merge: which metrics it tracks, and whether resolution is paused in its new status. */
export interface MergePolicy { tracks: (metric: SlaMetric) => boolean; resolutionPaused: boolean }

/** When a timer would be due if it ran from `now` (never: Infinity). */
const dueFrom = (t: SlaTimer, now: number, calendar: Calendar): number =>
  (t.state === "running" ? t.dueAt : addBusinessMs(calendar, now, t.targetMs - t.consumedMs)) ?? Infinity;

/**
 * SLA timers when an issue is merged into another (ADR-055): merging never drops what is owed. The merged issue's open
 * response and resolution timers — or their outstanding breaches — move to the kept issue with their clock. Where both
 * have an open one, the earlier deadline stays and the other is canceled; an outstanding breach on the kept issue covers
 * it already. A moved response timer counts as first or next response according to the kept issue. Everything else that
 * is unfinished on the merged issue is canceled. Pure: same number of timers in the same order; `moved` holds the
 * indexes of `merged` that now belong to the kept issue.
 */
export function mergeTimers(kept: MergeSide, merged: MergeSide, policy: MergePolicy, now: number): { kept: SlaTimer[]; merged: SlaTimer[]; moved: number[] } {
  const keptOut = [...kept.timers];
  const mergedOut = [...merged.timers];
  const moved: number[] = [];
  const latest = (side: MergeSide, metric: SlaMetric): number => side.timers.findLastIndex((t) => t.metric === metric);
  const overdue = (side: MergeSide, i: number): boolean => side.timers[i]?.state === "breached" && breachOutstanding(side.timers[i].metric, side);
  const response = (side: MergeSide): SlaMetric => (side.firstResponseAt === null ? "first_response" : "next_response");

  for (const [from, to] of [[response(merged), response(kept)], ["resolution", "resolution"]] as const) {
    const i = latest(merged, from);
    const timer = merged.timers[i];
    if (!timer || (isFinished(timer) && !overdue(merged, i)) || !policy.tracks(to) || overdue(kept, latest(kept, to))) continue;
    if (!isFinished(timer)) {
      const own = active(keptOut, to);
      if (own >= 0) {
        if (dueFrom(keptOut[own]!, now, kept.calendarFor(own)) <= dueFrom(timer, now, merged.calendarFor(i))) continue;
        keptOut[own] = cancelTimer(keptOut[own]!, now, kept.calendarFor(own));
      }
    }
    const pause = to === "resolution" && policy.resolutionPaused;
    mergedOut[i] = { ...(pause ? pauseTimer : resumeTimer)(timer, now, merged.calendarFor(i)), metric: to };
    moved.push(i);
  }
  mergedOut.forEach((t, i) => { if (!moved.includes(i) && !isFinished(t)) mergedOut[i] = cancelTimer(t, now, merged.calendarFor(i)); });
  return { kept: keptOut, merged: mergedOut, moved };
}

/**
 * Whether a breached target still needs the team (T-402b, the Breaching view): a breach is history once what it
 * measured happened or no longer applies — first response once the team has replied, next response while the issue is
 * not waiting on the team, follow-up once it is no longer blocked; a resolution breach stands while the issue is open.
 * The server's Breaching filter (`breachingCondition`) states the same rule in SQL; keep them in step.
 */
export function breachOutstanding(metric: SlaMetric, issue: { status: StatusCategory; firstResponseAt: string | Date | null }): boolean {
  if (!OPEN_CATEGORIES.includes(issue.status)) return false;
  switch (metric) {
    case "first_response": return issue.firstResponseAt === null;
    case "next_response": return issue.status === "triage" || issue.status === "waiting_on_us";
    case "follow_up": return issue.status === "blocked";
    case "resolution": return true;
  }
}
const OPEN_CATEGORIES: readonly StatusCategory[] = ["triage", "waiting_on_us", "waiting_on_customer", "blocked"];

/** A target as the API shows it (the latest timer of each metric, ADR-046). */
export interface SlaTargetView { metric: SlaMetric; state: SlaState; due_at: string | null; warned: boolean }

/**
 * How urgent an issue's SLA is right now, for pills and the Breaching view: "breached" (an outstanding breach),
 * "at_risk" (a running target past its warning time, or past due before the checker ran), "running", "paused", or null when
 * nothing is running or outstanding. `next` is the running target that is due first.
 */
export function slaUrgency(targets: readonly SlaTargetView[], issue: { status: StatusCategory; firstResponseAt: string | Date | null }, now: number):
  { level: "breached" | "at_risk" | "running" | "paused"; target: SlaTargetView } | null {
  const breached = targets.find((t) => t.state === "breached" && breachOutstanding(t.metric, issue));
  if (breached) return { level: "breached", target: breached };
  const running = targets.filter((t) => t.state === "running" && t.due_at).sort((a, b) => Date.parse(a.due_at!) - Date.parse(b.due_at!));
  const next = running[0];
  if (next) return { level: running.some((t) => t.warned || Date.parse(t.due_at!) <= now) ? "at_risk" : "running", target: running.find((t) => t.warned || Date.parse(t.due_at!) <= now) ?? next };
  const paused = targets.find((t) => t.state === "paused");
  return paused ? { level: "paused", target: paused } : null;
}
