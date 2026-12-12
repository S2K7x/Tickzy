import { useQuery } from "@tanstack/react-query";
import {
  addBusinessMs, businessScheduleSchema, isOpenAt, scheduleIntervals, WEEKDAYS, zonedTimeToInstant,
  type BusinessSchedule, type Weekday,
} from "@tickzy/shared/sla";
import { api } from "./api.ts";

/**
 * Business hours (T-403a, FR-5.1, ADR-045/046): `/v1/business-schedules` plus the pure helpers the settings page uses.
 * The preview runs the same engine as the server (`@tickzy/shared/sla`), so what an admin sees is what timers will do.
 */
export interface Hours { start: string; end: string }
export interface ScheduleOverride { date: string; name?: string; hours: Hours[] }
export interface Schedule {
  id: string;
  name: string;
  timezone: string;
  weekly: Record<Weekday, Hours[]>;
  overrides: ScheduleOverride[];
  archived: boolean;
  updated_at: string;
}

export const schedulesKey = (ws: string | null) => ["business-schedules", ws] as const;
export function useSchedules(ws: string | null, enabled = true) {
  return useQuery({ queryKey: schedulesKey(ws), queryFn: () => api<{ data: Schedule[] }>("/v1/business-schedules", { workspaceId: ws }), enabled: !!ws && enabled });
}

export const WEEKDAY_LABEL: Record<Weekday, string> = { mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday" };
const SHORT: Record<Weekday, string> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };

// ── Draft (what the form edits) ↔ API ─────────────────────────────────────────────────────────────────────────────
/** In the form a closing time of 00:00 means midnight at the end of the day (the API's "24:00"). */
export interface DraftOverride { date: string; name: string; closed: boolean; hours: Hours[] }
export interface ScheduleDraft { name: string; timezone: string; weekly: Record<Weekday, Hours[]>; overrides: DraftOverride[] }

const toForm = (h: Hours): Hours => ({ start: h.start, end: h.end === "24:00" ? "00:00" : h.end });
const toApi = (h: Hours): Hours => ({ start: h.start, end: h.end === "00:00" ? "24:00" : h.end });

export const DEFAULT_HOURS: Hours = { start: "09:00", end: "17:00" };

/** The browser's time zone, or UTC when it can't tell. */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** A new schedule starts as the common template: Monday to Friday, 09:00–17:00, in the admin's own time zone. */
export function newDraft(timezone = browserTimeZone()): ScheduleDraft {
  const weekly = Object.fromEntries(WEEKDAYS.map((d) => [d, d === "sat" || d === "sun" ? [] : [{ ...DEFAULT_HOURS }]])) as Record<Weekday, Hours[]>;
  return { name: "", timezone, weekly, overrides: [] };
}

export function draftFrom(s: Schedule): ScheduleDraft {
  return {
    name: s.name,
    timezone: s.timezone,
    weekly: Object.fromEntries(WEEKDAYS.map((d) => [d, (s.weekly[d] ?? []).map(toForm)])) as Record<Weekday, Hours[]>,
    overrides: s.overrides.map((o) => ({ date: o.date, name: o.name ?? "", closed: o.hours.length === 0, hours: o.hours.length ? o.hours.map(toForm) : [{ ...DEFAULT_HOURS }] })),
  };
}

/** The request body (name + definition); overrides sorted by date, blank names left out. */
export function draftToBody(d: ScheduleDraft): { name: string } & BusinessSchedule {
  return {
    name: d.name.trim(),
    timezone: d.timezone,
    weekly: Object.fromEntries(WEEKDAYS.map((day) => [day, d.weekly[day].map(toApi)])) as Record<Weekday, Hours[]>,
    overrides: [...d.overrides].sort((a, b) => a.date.localeCompare(b.date)).map((o) => ({
      date: o.date,
      ...(o.name.trim() ? { name: o.name.trim() } : {}),
      hours: o.closed ? [] : o.hours.map(toApi),
    })),
  };
}

/**
 * Problems in plain words, checked with the server's own schema (the server validates again). Empty = valid.
 * `definition` is the parsed schedule when valid, for the preview.
 */
export function checkDraft(d: ScheduleDraft): { problems: string[]; definition: BusinessSchedule | null } {
  const body = draftToBody(d);
  const problems: string[] = [];
  if (!body.name) problems.push("Give the schedule a name.");
  const parsed = businessScheduleSchema.safeParse({ timezone: body.timezone, weekly: body.weekly, overrides: body.overrides });
  if (!parsed.success) {
    for (const issue of parsed.error.issues) problems.push(describeIssue(issue.path, issue.message, body.overrides));
  }
  return { problems: [...new Set(problems)], definition: parsed.success ? parsed.data : null };
}

function describeIssue(path: readonly PropertyKey[], message: string, overrides: readonly { date: string }[]): string {
  const [where, key, a, b] = path;
  const text = message === "HH:MM" ? "enter a start and an end time" : message;
  if (where === "weekly" && typeof key === "string") return `${WEEKDAY_LABEL[key as Weekday] ?? key}, hours ${Number(a) + 1}: ${text}.`;
  if (where === "timezone") return "Choose a known time zone.";
  if (where === "overrides" && typeof key === "number") {
    const label = overrides[key]?.date ? overrides[key]!.date : `Date ${key + 1}`;
    if (a === "date") return `${label}: ${message === "not a real date" ? "not a real date" : "enter a date"}.`;
    if (a === "hours") return `${label}, hours ${Number(b) + 1}: ${text}.`;
    return `${label}: ${text}.`;
  }
  if (where === "overrides") return "Each date can be listed only once.";
  if (message === "open at least one hour a week") return "Open at least one hour a week.";
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

// ── Summaries and preview ─────────────────────────────────────────────────────────────────────────────────────────
const hoursText = (hours: readonly Hours[]) => (hours.length ? hours.map((h) => `${h.start}–${h.end}`).join(", ") : "closed");

/** "Mon–Fri 09:00–17:00 · Sat–Sun closed": consecutive days with the same hours grouped. */
export function weekSummary(weekly: Record<Weekday, readonly Hours[]>): string {
  const groups: { from: Weekday; to: Weekday; text: string }[] = [];
  for (const day of WEEKDAYS) {
    const text = hoursText(weekly[day] ?? []);
    const last = groups[groups.length - 1];
    if (last && last.text === text) last.to = day;
    else groups.push({ from: day, to: day, text });
  }
  return groups.map((g) => `${g.from === g.to ? SHORT[g.from] : `${SHORT[g.from]}–${SHORT[g.to]}`} ${g.text}`).join(" · ");
}

function localDate(tz: string, at: number): { y: number; m: number; d: number } {
  const p: Record<string, number> = {};
  for (const part of new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(at)) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  return { y: p.year!, m: p.month!, d: p.day! };
}

const clock = (tz: string, at: number) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
/** "Mon 15 Dec, 13:00" in the given time zone. */
export const formatInZone = (tz: string, at: number) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);

export interface PreviewDay { label: string; date: string; note: string | null; hours: string }
export interface SchedulePreview {
  openNow: boolean;
  /** When the schedule next opens (closed now) or closes (open now), within two weeks. */
  nextChange: number | null;
  days: PreviewDay[];
  /** Open time in the next 7 days, minutes. */
  weekMinutes: number;
  /** Deadlines of example targets started at `now`. */
  examples: { label: string; due: number | null }[];
}

export interface PreviewTarget { label: string; minutes: number }
export const PREVIEW_TARGETS: readonly PreviewTarget[] = [
  { label: "1 hour", minutes: 60 },
  { label: "4 hours", minutes: 240 },
  { label: "8 hours", minutes: 480 },
  { label: "24 hours", minutes: 1440 },
];

/**
 * The next seven local days of a schedule and when targets started now would be due (same engine as the server).
 * `targets`: the example targets (Settings), or a template's own targets (onboarding).
 */
export function previewSchedule(s: BusinessSchedule, now: number, targets: readonly PreviewTarget[] = PREVIEW_TARGETS): SchedulePreview {
  const tz = s.timezone;
  const today = localDate(tz, now);
  const overrides = new Map(s.overrides.map((o) => [o.date, o]));
  const days: PreviewDay[] = [];
  let weekMs = 0;
  for (let i = 0; i < 7; i++) {
    const base = new Date(Date.UTC(today.y, today.m - 1, today.d + i));
    const y = base.getUTCFullYear(), m = base.getUTCMonth() + 1, d = base.getUTCDate();
    const start = zonedTimeToInstant(tz, y, m, d, 0);
    const end = zonedTimeToInstant(tz, y, m, d + 1, 0);
    const open = scheduleIntervals(s, start, end);
    weekMs += open.reduce((sum, [a, b]) => sum + (b - a), 0);
    const date = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const o = overrides.get(date);
    days.push({
      label: new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(base),
      date,
      note: o ? (o.name || (o.hours.length ? "Special hours" : "Holiday")) : null,
      hours: open.length ? open.map(([a, b]) => `${clock(tz, a)}–${b >= end ? "24:00" : clock(tz, b)}`).join(", ") : "Closed",
    });
  }
  const openNow = isOpenAt([s], now);
  const first = scheduleIntervals(s, now, now + 14 * 86_400_000)[0];
  const nextChange = first ? (openNow ? first[1] : first[0]) : null;
  return {
    openNow,
    nextChange,
    days,
    weekMinutes: Math.round(weekMs / 60_000),
    examples: targets.map((t) => ({ label: t.label, due: addBusinessMs([s], now, t.minutes * 60_000) })),
  };
}

/** Every IANA zone the browser knows (with `current` kept even if the list lacks it, e.g. "UTC"). */
export function timeZones(current: string): string[] {
  let zones: string[];
  try {
    zones = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  } catch {
    zones = [];
  }
  const all = new Set(["UTC", ...zones]);
  if (current) all.add(current);
  return [...all].sort((a, b) => (a === "UTC" ? -1 : b === "UTC" ? 1 : a.localeCompare(b)));
}
