import { describe, expect, it } from "vitest";
import {
  EMPTY_SLA_STATE, WEEKDAYS, achieveTimer, addBusinessMs, applySlaEvent, businessMsBetween, businessScheduleSchema, cancelTimer,
  consumedAt, correctResponseTimers, isFinished, mergeTimers, isOpenAt, openIntervals, pauseTimer, recalendarTimer, remainingAt, replaySla, resumeTimer, settle,
  breachOutstanding, slaUrgency, startTimer, zonedTimeToInstant, type BusinessSchedule, type Calendar, type SlaEvent, type SlaPolicyTargets, type SlaTimer,
} from "./sla.ts";

const H = 3_600_000;
const M = 60_000;
const at = (iso: string): number => Date.parse(iso);
const weekdays = (start: string, end: string): BusinessSchedule["weekly"] =>
  Object.fromEntries(WEEKDAYS.map((d) => [d, d === "sat" || d === "sun" ? [] : [{ start, end }]])) as BusinessSchedule["weekly"];
const sched = (timezone: string, start = "09:00", end = "17:00", overrides: BusinessSchedule["overrides"] = []): BusinessSchedule =>
  businessScheduleSchema.parse({ timezone, weekly: weekdays(start, end), overrides });

const london = sched("Europe/London");
const newYork = sched("America/New_York");

// Deterministic PRNG (mulberry32) for property tests: a failure prints its seed and is reproducible.
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ZONES = ["UTC", "Europe/London", "America/New_York", "Asia/Kolkata", "Australia/Lord_Howe", "Pacific/Chatham", "America/Sao_Paulo", "Asia/Tokyo"];
function randomSchedule(r: () => number): BusinessSchedule {
  const hhmm = (min: number): string => (min >= 1440 ? "24:00" : `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`);
  const day = (): { start: string; end: string }[] => {
    if (r() < 0.25) return [];
    const out = [];
    let cursor = Math.floor(r() * 10) * 60;
    for (let n = 0; n < 1 + Math.floor(r() * 3) && cursor < 1380; n++) {
      const s = cursor + Math.floor(r() * 4) * 30;
      const e = Math.min(1440, s + 30 + Math.floor(r() * 16) * 30);
      if (s >= e) break;
      out.push({ start: hhmm(s), end: hhmm(e) });
      cursor = e;
    }
    return out;
  };
  const weekly = Object.fromEntries(WEEKDAYS.map((d) => [d, day()])) as BusinessSchedule["weekly"];
  if (WEEKDAYS.every((d) => weekly[d].length === 0)) weekly.mon = [{ start: "09:00", end: "17:00" }];
  const overrides = r() < 0.5 ? [{ date: "2027-03-29", hours: [] }, { date: "2027-11-01", hours: [{ start: "10:00", end: "12:00" }] }] : [];
  return businessScheduleSchema.parse({ timezone: ZONES[Math.floor(r() * ZONES.length)], weekly, overrides });
}
function randomCalendar(r: () => number): Calendar {
  const n = Math.floor(r() * 3); // 0 = 24/7
  return Array.from({ length: n }, () => randomSchedule(r));
}
const BASE = at("2027-01-01T00:00:00Z");
const randomInstant = (r: () => number): number => BASE + Math.floor(r() * 365 * 24 * 60) * M + (r() < 0.2 ? Math.floor(r() * M) : 0);
const RUNS = 150;
function property(name: string, f: (r: () => number, seed: number) => void): void {
  it(`property: ${name}`, () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      try {
        f(rng(seed), seed);
      } catch (e) {
        throw new Error(`seed ${seed}: ${(e as Error).message}`, { cause: e });
      }
    }
  });
}

describe("schedule validation", () => {
  it("accepts a normal schedule and rejects bad input", () => {
    expect(() => sched("Europe/Berlin")).not.toThrow();
    const ok = { timezone: "UTC", weekly: weekdays("09:00", "17:00"), overrides: [] };
    const bad = (patch: object) => businessScheduleSchema.safeParse({ ...ok, ...patch }).success;
    expect(bad({})).toBe(true);
    expect(bad({ timezone: "Mars/Olympus" })).toBe(false);
    expect(bad({ weekly: weekdays("17:00", "09:00") })).toBe(false); // overnight must be split at midnight
    expect(bad({ weekly: weekdays("09:00", "24:00") })).toBe(true);
    expect(bad({ weekly: weekdays("24:00", "24:00") })).toBe(false);
    expect(bad({ weekly: weekdays("9:00", "17:00") })).toBe(false);
    expect(bad({ weekly: Object.fromEntries(WEEKDAYS.map((d) => [d, []])) })).toBe(false); // never open
    expect(bad({ weekly: { ...weekdays("09:00", "17:00"), holiday: [] } })).toBe(false); // strict
    expect(bad({ overrides: [{ date: "2027-02-30", hours: [] }] })).toBe(false);
    expect(bad({ overrides: [{ date: "2027-12-25", hours: [] }, { date: "2027-12-25", hours: [] }] })).toBe(false);
    expect(bad({ overrides: [{ date: "2027-12-25", name: "Christmas", hours: [] }] })).toBe(true);
  });
});

describe("time zones", () => {
  it("maps wall-clock time to instants, including DST gaps and overlaps", () => {
    expect(zonedTimeToInstant("UTC", 2027, 6, 1, 9 * 60)).toBe(at("2027-06-01T09:00:00Z"));
    expect(zonedTimeToInstant("Europe/London", 2027, 7, 1, 9 * 60)).toBe(at("2027-07-01T08:00:00Z")); // BST
    expect(zonedTimeToInstant("Asia/Kolkata", 2027, 1, 1, 9 * 60)).toBe(at("2027-01-01T03:30:00Z"));
    // New York springs forward 2027-03-14 02:00 → 03:00: 02:30 does not exist → 03:30 EDT.
    expect(zonedTimeToInstant("America/New_York", 2027, 3, 14, 150)).toBe(at("2027-03-14T07:30:00Z"));
    // Falls back 2027-11-07 02:00 → 01:00: 01:30 happens twice → the first (EDT).
    expect(zonedTimeToInstant("America/New_York", 2027, 11, 7, 90)).toBe(at("2027-11-07T05:30:00Z"));
    expect(zonedTimeToInstant("America/New_York", 2027, 11, 7, 24 * 60)).toBe(at("2027-11-08T05:00:00Z")); // 24:00 = next midnight
    // East of UTC: London springs forward 2027-03-28 01:00 GMT → 02:00 BST, falls back 2027-10-31 02:00 BST → 01:00 GMT.
    expect(zonedTimeToInstant("Europe/London", 2027, 3, 28, 90)).toBe(at("2027-03-28T01:30:00Z")); // 01:30 skipped → 02:30 BST
    expect(zonedTimeToInstant("Europe/London", 2027, 10, 31, 90)).toBe(at("2027-10-31T00:30:00Z")); // first 01:30 (BST)
    expect(zonedTimeToInstant("Europe/Berlin", 2027, 10, 31, 150)).toBe(at("2027-10-31T00:30:00Z")); // first 02:30 (CEST)
    expect(zonedTimeToInstant("Australia/Lord_Howe", 2027, 4, 4, 105)).toBe(at("2027-04-03T14:45:00Z")); // 30-minute shift, first 01:45
  });

  it("counts a 24-hour day as 23 h / 25 h on DST changes", () => {
    const allDay = businessScheduleSchema.parse({ timezone: "America/New_York", weekly: Object.fromEntries(WEEKDAYS.map((d) => [d, [{ start: "00:00", end: "24:00" }]])), overrides: [] });
    expect(businessMsBetween([allDay], at("2027-03-14T05:00:00Z"), at("2027-03-15T04:00:00Z"))).toBe(23 * H);
    expect(businessMsBetween([allDay], at("2027-03-14T04:00:00Z"), at("2027-03-15T04:00:00Z"))).toBe(24 * H); // continuous 24/7
    const sunday = businessScheduleSchema.parse({ timezone: "America/New_York", weekly: { ...Object.fromEntries(WEEKDAYS.map((d) => [d, []])), sun: [{ start: "00:00", end: "24:00" }] }, overrides: [] });
    expect(businessMsBetween([sunday], at("2027-11-06T00:00:00Z"), at("2027-11-09T00:00:00Z"))).toBe(25 * H);
  });
});

describe("time-zone properties", () => {
  property("wall clock → instant round-trips (to the first occurrence of a repeated time)", (r) => {
    const tz = ZONES[Math.floor(r() * ZONES.length)]!;
    // Bias towards DST transition days.
    const t = r() < 0.5 ? Math.floor(randomInstant(r) / M) * M : at(["2027-03-14T06:00:00Z", "2027-03-28T00:30:00Z", "2027-04-03T14:00:00Z", "2027-10-31T00:00:00Z", "2027-11-07T05:00:00Z", "2027-09-25T13:00:00Z"][Math.floor(r() * 6)]!) + Math.floor(r() * 240) * M;
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
      .formatToParts(t).filter((x) => x.type !== "literal").map((x) => [x.type, Number(x.value)]));
    const back = zonedTimeToInstant(tz, p.year!, p.month!, p.day!, p.hour! * 60 + p.minute!);
    expect(back).toBeLessThanOrEqual(t);
    expect(t - back === 0 || t - back === 30 * M || t - back === H).toBe(true); // equal, or the earlier of two occurrences
  });
});

describe("business time", () => {
  it("counts 9–17 weekdays in the schedule's zone", () => {
    // Fri 2027-01-08 16:00 London → Mon 10:00: 1 h Friday + 1 h Monday.
    expect(businessMsBetween([london], at("2027-01-08T16:00:00Z"), at("2027-01-11T10:00:00Z"))).toBe(2 * H);
    // Same wall-clock window in New York is 5 h later in UTC.
    expect(businessMsBetween([newYork], at("2027-01-08T21:00:00Z"), at("2027-01-11T15:00:00Z"))).toBe(2 * H);
    expect(isOpenAt([london], at("2027-01-11T09:00:00Z"))).toBe(true);
    expect(isOpenAt([london], at("2027-01-11T17:00:00Z"))).toBe(false);
  });

  it("finds deadlines across nights and weekends", () => {
    // 4 business hours from Fri 15:00 London → Mon 11:00.
    expect(addBusinessMs([london], at("2027-01-08T15:00:00Z"), 4 * H)).toBe(at("2027-01-11T11:00:00Z"));
    // Starting while closed: the clock starts at opening.
    expect(addBusinessMs([london], at("2027-01-09T12:00:00Z"), 30 * M)).toBe(at("2027-01-11T09:30:00Z"));
    expect(addBusinessMs([], at("2027-01-09T12:00:00Z"), 30 * M)).toBe(at("2027-01-09T12:30:00Z")); // 24/7
  });

  it("closes on holidays and uses special hours on overrides", () => {
    const withHoliday = sched("Europe/London", "09:00", "17:00", [{ date: "2027-01-11", name: "Closed", hours: [] }, { date: "2027-01-12", hours: [{ start: "12:00", end: "14:00" }] }]);
    expect(businessMsBetween([withHoliday], at("2027-01-11T00:00:00Z"), at("2027-01-12T00:00:00Z"))).toBe(0);
    expect(businessMsBetween([withHoliday], at("2027-01-12T00:00:00Z"), at("2027-01-13T00:00:00Z"))).toBe(2 * H);
    // A Saturday override opens a normally closed day.
    const saturday = sched("Europe/London", "09:00", "17:00", [{ date: "2027-01-09", hours: [{ start: "10:00", end: "11:00" }] }]);
    expect(addBusinessMs([saturday], at("2027-01-08T16:30:00Z"), H)).toBe(at("2027-01-09T10:30:00Z"));
  });

  it("counts while ANY schedule is open (London + New York)", () => {
    // Mon 2027-01-11: London 09–17Z, New York 14–22Z → union 09–22Z = 13 h.
    expect(businessMsBetween([london, newYork], at("2027-01-11T00:00:00Z"), at("2027-01-12T00:00:00Z"))).toBe(13 * H);
    expect(openIntervals([london, newYork], at("2027-01-11T00:00:00Z"), at("2027-01-12T00:00:00Z"))).toEqual([[at("2027-01-11T09:00:00Z"), at("2027-01-11T22:00:00Z")]]);
    const split = businessScheduleSchema.parse({ timezone: "UTC", weekly: { ...weekdays("09:00", "12:00"), mon: [{ start: "09:00", end: "12:00" }, { start: "12:00", end: "17:00" }] }, overrides: [] });
    expect(openIntervals([split], at("2027-01-11T00:00:00Z"), at("2027-01-12T00:00:00Z"))).toEqual([[at("2027-01-11T09:00:00Z"), at("2027-01-11T17:00:00Z")]]); // adjacent hours merge
    // London is on holiday: only New York counts.
    const londonHoliday = sched("Europe/London", "09:00", "17:00", [{ date: "2027-01-11", hours: [] }]);
    expect(businessMsBetween([londonHoliday, newYork], at("2027-01-11T00:00:00Z"), at("2027-01-12T00:00:00Z"))).toBe(8 * H);
  });

  it("returns null when no open time exists within the horizon", () => {
    const yearOff = sched("UTC", "09:00", "17:00", Array.from({ length: 450 }, (_, i) => ({ date: new Date(BASE + i * 86_400_000).toISOString().slice(0, 10), hours: [] })));
    expect(addBusinessMs([yearOff], BASE, H)).toBeNull();
    expect(startTimer("resolution", H, BASE, [yearOff]).dueAt).toBeNull();
  });
});

describe("business time properties", () => {
  property("additive: t(a,c) = t(a,b) + t(b,c)", (r) => {
    const cal = randomCalendar(r);
    const [a, b, c] = [randomInstant(r), randomInstant(r), randomInstant(r)].sort((x, y) => x - y) as [number, number, number];
    expect(businessMsBetween(cal, a, c)).toBe(businessMsBetween(cal, a, b) + businessMsBetween(cal, b, c));
  });

  property("bounded by wall time; 24/7 equals wall time", (r) => {
    const cal = randomCalendar(r);
    const a = randomInstant(r);
    const b = a + Math.floor(r() * 30 * 24 * 60) * M;
    const t = businessMsBetween(cal, a, b);
    expect(t).toBeGreaterThanOrEqual(0);
    expect(t).toBeLessThanOrEqual(b - a);
    expect(businessMsBetween([], a, b)).toBe(b - a);
  });

  property("deadline is exact and earliest: t(from, due) = ms and t(from, due-1) < ms", (r) => {
    const cal = randomCalendar(r);
    const from = randomInstant(r);
    const ms = (1 + Math.floor(r() * 3 * 24 * 60)) * M;
    const due = addBusinessMs(cal, from, ms);
    expect(due).not.toBeNull();
    expect(businessMsBetween(cal, from, due!)).toBe(ms);
    expect(businessMsBetween(cal, from, due! - 1)).toBeLessThan(ms);
    expect(isOpenAt(cal, due! - 1)).toBe(true);
  });

  property("deadlines are monotonic in the amount", (r) => {
    const cal = randomCalendar(r);
    const from = randomInstant(r);
    const a = (1 + Math.floor(r() * 2000)) * M;
    const b = a + Math.floor(r() * 2000) * M;
    expect(addBusinessMs(cal, from, a)!).toBeLessThanOrEqual(addBusinessMs(cal, from, b)!);
  });

  property("any-open: union ≥ each schedule, ≤ their sum", (r) => {
    const s1 = randomSchedule(r);
    const s2 = randomSchedule(r);
    const a = randomInstant(r);
    const b = a + Math.floor(r() * 14 * 24 * 60) * M;
    const u = businessMsBetween([s1, s2], a, b);
    const t1 = businessMsBetween([s1], a, b);
    const t2 = businessMsBetween([s2], a, b);
    expect(u).toBeGreaterThanOrEqual(Math.max(t1, t2));
    expect(u).toBeLessThanOrEqual(t1 + t2);
    expect(businessMsBetween([s1, s1], a, b)).toBe(t1);
  });

  property("open intervals are sorted, disjoint and inside the window", (r) => {
    const cal = randomCalendar(r);
    const a = randomInstant(r);
    const b = a + Math.floor(r() * 10 * 24 * 60) * M;
    let prev = a;
    for (const [s, e] of openIntervals(cal, a, b)) {
      expect(s).toBeGreaterThanOrEqual(prev);
      expect(e).toBeGreaterThan(s);
      expect(e).toBeLessThanOrEqual(b);
      prev = e;
    }
  });
});

describe("timers", () => {
  const cal = [london];
  const mon9 = at("2027-01-11T09:00:00Z");

  it("runs, breaches at the deadline, and stays breached", () => {
    const t = startTimer("first_response", 2 * H, mon9, cal);
    expect(t.dueAt).toBe(mon9 + 2 * H);
    expect(remainingAt(t, mon9 + 30 * M, cal)).toBe(90 * M);
    expect(settle(t, mon9 + 2 * H - 1).state).toBe("running");
    const b = settle(t, mon9 + 2 * H);
    expect(b).toMatchObject({ state: "breached", finishedAt: mon9 + 2 * H, consumedMs: 2 * H });
    // A reply after the deadline does not turn a breach into an achievement.
    expect(achieveTimer(t, mon9 + 3 * H, cal).state).toBe("breached");
    expect(achieveTimer(b, mon9 + 3 * H, cal)).toBe(b);
  });

  it("achieves before the deadline and records consumed business time", () => {
    // Started Fri 16:00, answered Mon 09:30: 1.5 business hours, not 65.5 wall hours.
    const t = startTimer("first_response", 4 * H, at("2027-01-08T16:00:00Z"), cal);
    const a = achieveTimer(t, at("2027-01-11T09:30:00Z"), cal);
    expect(a).toMatchObject({ state: "achieved", consumedMs: 90 * M, finishedAt: at("2027-01-11T09:30:00Z"), dueAt: null });
  });

  it("pauses with the exact remaining time and resumes with a new deadline", () => {
    const t = startTimer("resolution", 8 * H, mon9, cal);
    const p = pauseTimer(t, mon9 + 3 * H, cal); // 12:00
    expect(p).toMatchObject({ state: "paused", consumedMs: 3 * H, dueAt: null });
    expect(remainingAt(p, mon9 + 100 * H, cal)).toBe(5 * H); // frozen while paused
    expect(settle(p, mon9 + 1000 * H)).toBe(p); // a paused timer cannot breach
    const r = resumeTimer(p, at("2027-01-12T15:00:00Z"), cal); // Tue 15:00: 2 h today + 3 h Wed
    expect(r).toMatchObject({ state: "running", dueAt: at("2027-01-13T12:00:00Z") });
    expect(resumeTimer(r, at("2027-01-12T16:00:00Z"), cal)).toBe(r); // resuming a running timer does nothing
  });

  it("keeps consumed time and moves the deadline when hours change", () => {
    const t = startTimer("resolution", 8 * H, mon9, cal); // due Mon 17:00
    const later = sched("Europe/London", "09:00", "13:00"); // shortened to 09–13 at 11:00
    const c = recalendarTimer(t, mon9 + 2 * H, cal, [later]);
    expect(consumedAt(c, mon9 + 2 * H, [later])).toBe(2 * H);
    expect(c.consumedMs).toBe(2 * H);
    // 6 h left under 09–13: 2 h Mon (11–13) + 4 h Tue → Tue 13:00.
    expect(c.dueAt).toBe(at("2027-01-12T13:00:00Z"));
    // Paused and finished timers keep their state; a paused one picks up the new hours on resume.
    const paused = pauseTimer(t, mon9 + H, cal);
    expect(recalendarTimer(paused, mon9 + 2 * H, cal, [later])).toEqual(paused);
    const done = cancelTimer(t, mon9 + H, cal);
    expect(recalendarTimer(done, mon9 + 2 * H, cal, [later])).toBe(done);
  });

  it("a deadline already passed when hours change is a breach under the old hours", () => {
    const t = startTimer("first_response", H, mon9, cal);
    const c = recalendarTimer(t, mon9 + 2 * H, cal, [sched("Europe/London", "09:00", "24:00")]);
    expect(c).toMatchObject({ state: "breached", finishedAt: mon9 + H });
  });
});

describe("timer properties", () => {
  property("consumed never decreases and never exceeds the target; finished timers are final", (r) => {
    let c = randomCalendar(r);
    let now = randomInstant(r);
    let t: SlaTimer = startTimer("resolution", (1 + Math.floor(r() * 3000)) * M, now, c);
    let last = 0;
    let finished: SlaTimer | null = null;
    for (let step = 0; step < 12; step++) {
      now += Math.floor(r() * 3000) * M;
      const op = r();
      if (op < 0.25) t = pauseTimer(t, now, c);
      else if (op < 0.5) t = resumeTimer(t, now, c);
      else if (op < 0.65) {
        const next = randomCalendar(r);
        t = recalendarTimer(t, now, c, next);
        c = next;
      } else if (op < 0.72) t = achieveTimer(t, now, c);
      else if (op < 0.76) t = cancelTimer(t, now, c);
      else t = settle(t, now);
      const consumed = consumedAt(t, now, c);
      expect(consumed).toBeGreaterThanOrEqual(last);
      expect(consumed).toBeLessThanOrEqual(t.targetMs);
      last = consumed;
      if (finished) expect(t).toEqual(finished);
      else if (isFinished(t)) finished = t;
      if (t.state === "running" && t.dueAt !== null) {
        expect(businessMsBetween(c, t.resumedAt!, t.dueAt)).toBe(t.targetMs - t.consumedMs); // remaining follows current hours
      }
    }
  });
});

describe("issue reducer", () => {
  const cal = [london];
  const policy: SlaPolicyTargets = {
    targets: { first_response: { minutes: 60, calendar: cal }, next_response: { minutes: 120, calendar: cal }, follow_up: { minutes: 240, calendar: cal }, resolution: { minutes: 8 * 60, calendar: cal } },
    pauseResolutionIn: ["waiting_on_customer"],
  };
  const t0 = at("2027-01-11T09:00:00Z");
  const ev = (minutes: number, e: Omit<SlaEvent, "at"> & Record<string, unknown>): SlaEvent => ({ ...e, at: t0 + minutes * M }) as SlaEvent;
  const summary = (s: { timers: SlaTimer[] }) => s.timers.map((t) => `${t.metric}:${t.state}`);

  it("first response, waiting on customer pauses resolution, next response, resolve", () => {
    const s = replaySla([
      ev(0, { type: "issue_created", status: "triage" }),
      ev(30, { type: "team_reply" }),
      ev(30, { type: "status_changed", from: "triage", to: "waiting_on_customer" }),
      ev(90, { type: "customer_message" }),
      ev(90, { type: "status_changed", from: "waiting_on_customer", to: "waiting_on_us" }),
      ev(100, { type: "customer_message" }), // second message: still one next_response
      ev(150, { type: "team_reply" }),
      ev(200, { type: "status_changed", from: "waiting_on_us", to: "resolved" }),
    ], policy);
    expect(summary(s)).toEqual(["first_response:achieved", "resolution:achieved", "next_response:achieved"]);
    const [first, resolution, next] = s.timers as [SlaTimer, SlaTimer, SlaTimer];
    expect(first.consumedMs).toBe(30 * M);
    expect(next.consumedMs).toBe(60 * M);
    expect(resolution.consumedMs).toBe((30 + 110) * M); // 30 min, paused 60 min, then 110 min
  });

  it("customer messages before any team reply do not start next_response", () => {
    const s = replaySla([ev(0, { type: "issue_created", status: "triage" }), ev(10, { type: "customer_message" })], policy);
    expect(summary(s)).toEqual(["first_response:running", "resolution:running"]);
    const noFirst = replaySla([ev(0, { type: "issue_created", status: "triage" }), ev(10, { type: "customer_message" })], { ...policy, targets: { next_response: policy.targets.next_response! } });
    expect(noFirst.timers).toEqual([]);
  });

  it("breaches a missed first response and keeps it breached after the reply", () => {
    const s = replaySla([ev(0, { type: "issue_created", status: "triage" }), ev(90, { type: "team_reply" })], { ...policy, targets: { first_response: policy.targets.first_response! } });
    expect(s.timers[0]).toMatchObject({ state: "breached", finishedAt: t0 + 60 * M });
  });

  it("follow-up runs while blocked and restarts after each update", () => {
    const s = replaySla([
      ev(0, { type: "issue_created", status: "triage" }),
      ev(10, { type: "team_reply" }),
      ev(10, { type: "status_changed", from: "triage", to: "blocked" }),
      ev(100, { type: "team_reply" }), // update while blocked: achieved, new one starts
      ev(200, { type: "customer_message" }), // customer speaks: follow_up canceled, next_response starts
      ev(220, { type: "team_reply" }),
      ev(300, { type: "status_changed", from: "blocked", to: "waiting_on_us" }), // leaving blocked cancels
    ], policy);
    expect(summary(s)).toEqual(["first_response:achieved", "resolution:running", "follow_up:achieved", "follow_up:canceled", "next_response:achieved", "follow_up:canceled"]);
    expect(s.status).toBe("waiting_on_us");
  });

  it("resolving cancels open response targets; ignoring cancels everything; finished targets survive reopen", () => {
    const resolved = replaySla([ev(0, { type: "issue_created", status: "triage" }), ev(5, { type: "status_changed", from: "triage", to: "resolved" })], policy);
    expect(summary(resolved)).toEqual(["first_response:canceled", "resolution:achieved"]);
    const reopened = applySlaEvent(resolved, ev(50, { type: "status_changed", from: "resolved", to: "waiting_on_us" }), policy);
    expect(summary(reopened)).toEqual(summary(resolved));
    const ignored = replaySla([ev(0, { type: "issue_created", status: "triage" }), ev(5, { type: "status_changed", from: "triage", to: "ignored" })], policy);
    expect(summary(ignored)).toEqual(["first_response:canceled", "resolution:canceled"]);
    expect(replaySla([ev(0, { type: "issue_created", status: "ignored" })], policy)).toEqual({ ...EMPTY_SLA_STATE, status: "ignored" });
  });

  it("an existing timer keeps counting in its own calendar (timerCalendar)", () => {
    const day: SlaPolicyTargets = { targets: { resolution: { minutes: 24 * 60, calendar: cal } }, pauseResolutionIn: ["waiting_on_customer"] };
    const started = replaySla([ev(0, { type: "issue_created", status: "triage" })], day); // Mon 09:00, London hours
    const pause = { type: "status_changed", at: at("2027-01-12T08:00:00Z"), from: "triage", to: "waiting_on_customer" } as const; // Tue 08:00
    const nowAllDay: SlaPolicyTargets = { ...day, targets: { resolution: { minutes: 24 * 60, calendar: [] } } }; // policy edited to 24/7
    expect(applySlaEvent(started, pause, nowAllDay).timers[0]!.consumedMs).toBe(23 * H); // counted in the new calendar
    expect(applySlaEvent(started, pause, { ...nowAllDay, timerCalendar: (i) => (i === 0 ? cal : undefined) }).timers[0]!.consumedMs).toBe(8 * H); // its own
  });

  it("an issue created while waiting on the customer starts with resolution paused", () => {
    const s = replaySla([ev(0, { type: "issue_created", status: "waiting_on_customer" })], policy);
    expect(summary(s)).toEqual(["first_response:running", "resolution:paused"]);
  });

  property("reducer: at most one unfinished timer per metric; finished timers never change", (r) => {
    const statuses = ["triage", "waiting_on_us", "waiting_on_customer", "blocked", "resolved", "closed", "ignored"] as const;
    const pol: SlaPolicyTargets = { targets: { ...policy.targets, resolution: { minutes: 600, calendar: randomCalendar(r) } }, pauseResolutionIn: r() < 0.5 ? ["waiting_on_customer", "blocked"] : [] };
    let status: (typeof statuses)[number] = "triage";
    let now = randomInstant(r);
    let s = applySlaEvent(EMPTY_SLA_STATE, { type: "issue_created", at: now, status }, pol);
    for (let i = 0; i < 25; i++) {
      now += Math.floor(r() * 600) * M;
      const x = r();
      let e: SlaEvent;
      if (x < 0.35) e = { type: "customer_message", at: now };
      else if (x < 0.7) e = { type: "team_reply", at: now };
      else {
        const to = statuses[Math.floor(r() * statuses.length)]!;
        e = { type: "status_changed", at: now, from: status, to };
        status = to;
      }
      const next = applySlaEvent(s, e, pol);
      s.timers.forEach((t, j) => { if (isFinished(t)) expect(next.timers[j]).toEqual(t); });
      expect(next.timers.length).toBeGreaterThanOrEqual(s.timers.length);
      for (const m of ["first_response", "next_response", "follow_up", "resolution"] as const) {
        expect(next.timers.filter((t) => t.metric === m && !isFinished(t)).length).toBeLessThanOrEqual(1);
      }
      expect(next.timers.filter((t) => t.metric === "first_response").length).toBeLessThanOrEqual(1);
      expect(next.timers.filter((t) => t.metric === "resolution").length).toBeLessThanOrEqual(1);
      s = next;
    }
  });
});

describe("response timers after messages moved to another issue (ADR-054)", () => {
  const cal: Calendar = []; // 24/7
  const fix = (timers: SlaTimer[], left: { customerAt?: number[]; teamAt?: number[]; movedTeamAt?: number[] }, now = 100 * M) =>
    correctResponseTimers(timers, { customerAt: [], teamAt: [], movedTeamAt: [], ...left }, now, () => cal);
  const met = (metric: "first_response" | "next_response", from: number, end: number, target = 60 * M) => achieveTimer(startTimer(metric, target, from, cal), end, cal);

  it("a first response met only by a moved reply runs again from the start", () => {
    const [t] = fix([met("first_response", 0, 10 * M)], { customerAt: [0], movedTeamAt: [10 * M] });
    expect(t).toEqual(startTimer("first_response", 60 * M, 0, cal));
  });
  it("the first remaining reply decides: met when in time, missed when late", () => {
    expect(fix([met("first_response", 0, 10 * M)], { customerAt: [0], teamAt: [30 * M], movedTeamAt: [10 * M] })[0]).toMatchObject({ state: "achieved", finishedAt: 30 * M });
    expect(fix([met("first_response", 0, 10 * M)], { customerAt: [0], teamAt: [90 * M], movedTeamAt: [10 * M] })[0]).toMatchObject({ state: "breached", finishedAt: 60 * M });
  });
  it("timers met by a remaining reply, breaches and other metrics are untouched", () => {
    const keep = [met("first_response", 0, 10 * M), settle(startTimer("next_response", 5 * M, 20 * M, cal), 60 * M), startTimer("resolution", 99 * M, 0, cal)];
    expect(fix(keep, { customerAt: [0, 20 * M], teamAt: [10 * M], movedTeamAt: [30 * M] })).toEqual(keep);
    const answeredHere = [met("next_response", 20 * M, 40 * M)]; // started by a message that moved, answered by one that stayed
    expect(fix(answeredHere, { customerAt: [0, 25 * M], teamAt: [10 * M, 40 * M], movedTeamAt: [50 * M] })).toEqual(answeredHere);
  });
  it("a next response met by a moved reply runs again from the first remaining customer message", () => {
    const timers = [met("first_response", 0, 10 * M), met("next_response", 20 * M, 40 * M)];
    expect(fix(timers, { customerAt: [0, 25 * M], teamAt: [10 * M], movedTeamAt: [40 * M] })[1]).toEqual(startTimer("next_response", 60 * M, 25 * M, cal));
    expect(fix(timers, { customerAt: [0], teamAt: [10 * M], movedTeamAt: [40 * M] })[1]).toEqual(timers[1]); // nobody left waiting: recorded as it was
  });
  it("an open next response is canceled when nobody here waits, or when first response covers the wait again", () => {
    const open = startTimer("next_response", 200 * M, 20 * M, cal);
    expect(fix([open], { customerAt: [0], teamAt: [10 * M] })[0]).toMatchObject({ state: "canceled", finishedAt: 100 * M });
    expect(fix([open], { customerAt: [0, 20 * M], teamAt: [10 * M] })[0]).toBe(open);
    const noReplyLeft = fix([met("first_response", 0, 10 * M), open], { customerAt: [0, 20 * M], movedTeamAt: [10 * M] });
    expect(noReplyLeft.map((t) => t.state)).toEqual(["running", "canceled"]);
    // Both met by moved replies: only the first response runs again.
    const bothMoved = fix([met("first_response", 0, 10 * M), met("next_response", 20 * M, 40 * M)], { customerAt: [0, 20 * M], movedTeamAt: [10 * M, 40 * M] });
    expect(bothMoved.map((t) => t.state)).toEqual(["running", "achieved"]);
  });
  it("never leaves two open timers of one metric", () => {
    const history = [met("first_response", 0, 5 * M), met("next_response", 10 * M, 20 * M), met("next_response", 30 * M, 40 * M), startTimer("next_response", 60 * M, 50 * M, cal)];
    const out = fix(history, { customerAt: [0, 10 * M, 30 * M, 50 * M], teamAt: [5 * M], movedTeamAt: [20 * M, 40 * M] });
    expect(out.map((t) => t.state)).toEqual(["achieved", "running", "canceled", "canceled"]);
    expect(out[1]!.startedAt).toBe(10 * M);
  });
});

describe("timers after a merge (T-305b-2c-2, ADR-055)", () => {
  const cal: Calendar = []; // 24/7
  const now = 100 * M;
  type Side = Parameters<typeof mergeTimers>[0];
  const side = (timers: SlaTimer[], over: Partial<Side> = {}): Side => ({ timers, calendarFor: () => cal, status: "waiting_on_us", firstResponseAt: null, ...over });
  const all = { tracks: () => true, resolutionPaused: false };
  const first = (from: number, target = 200 * M) => startTimer("first_response", target, from, cal);
  const next = (from: number, target = 200 * M) => startTimer("next_response", target, from, cal);
  const resolution = (from: number, target = 500 * M) => startTimer("resolution", target, from, cal);
  const replied = { firstResponseAt: new Date(5 * M) };

  it("the earlier open clock stays, on a tie the kept issue's own", () => {
    const early = mergeTimers(side([first(20 * M)]), side([first(10 * M)]), all, now);
    expect(early.moved).toEqual([0]);
    expect(early.merged[0]).toEqual(first(10 * M));
    expect(early.kept[0]).toMatchObject({ state: "canceled", finishedAt: now });
    for (const from of [20, 30]) {
      const late = mergeTimers(side([first(20 * M)]), side([first(from * M)]), all, now);
      expect(late).toMatchObject({ moved: [], kept: [first(20 * M)], merged: [{ state: "canceled", finishedAt: now }] });
    }
  });
  it("a moved response clock counts by whether the kept issue was answered", () => {
    expect(mergeTimers(side([], replied), side([first(0)]), all, now).merged[0]).toEqual({ ...first(0), metric: "next_response" });
    expect(mergeTimers(side([], {}), side([next(0)], replied), all, now).merged[0]).toEqual({ ...next(0), metric: "first_response" });
  });
  it("only outstanding breaches move, next to the kept issue's own clock", () => {
    const missed = settle(first(0, 50 * M), now);
    const r = mergeTimers(side([first(20 * M)]), side([missed]), all, now);
    expect(r).toMatchObject({ moved: [0], merged: [missed], kept: [{ state: "running" }] });
    // Answered late, or no longer open: history of the merged issue.
    expect(mergeTimers(side([]), side([missed], replied), all, now).moved).toEqual([]);
    expect(mergeTimers(side([]), side([missed], { status: "resolved" }), all, now).moved).toEqual([]);
    const lateResolution = settle(resolution(0, 50 * M), now);
    expect(mergeTimers(side([resolution(0)]), side([lateResolution]), all, now).moved).toEqual([0]);
  });
  it("an outstanding breach on the kept issue covers it: nothing moves", () => {
    const missed = settle(first(0, 50 * M), now);
    expect(mergeTimers(side([missed]), side([first(0)]), all, now)).toMatchObject({ moved: [], kept: [missed], merged: [{ state: "canceled" }] });
    // ... but not a breach that was answered since.
    const answered = settle(next(0, 50 * M), now);
    expect(mergeTimers(side([answered], { ...replied, status: "waiting_on_customer" }), side([first(0)]), all, now).moved).toEqual([0]);
  });
  it("resolution clocks compare by the time left and follow the kept issue's status", () => {
    const paused = pauseTimer(resolution(0, 100 * M), 60 * M, cal); // 40 minutes left
    const running = resolution(50 * M, 100 * M); // due in 50 minutes
    const r = mergeTimers(side([running]), side([paused]), all, now);
    expect(r.moved).toEqual([0]);
    expect(r.merged[0]).toMatchObject({ state: "running", consumedMs: 60 * M, resumedAt: now, dueAt: now + 40 * M });
    const p = mergeTimers(side([pauseTimer(resolution(0), 10 * M, cal)]), side([running]), { ...all, resolutionPaused: true }, now);
    expect(p.merged[0]).toMatchObject({ state: "paused", consumedMs: 50 * M, dueAt: null });
    expect(mergeTimers(side([running]), side([pauseTimer(resolution(0, 200 * M), 60 * M, cal)]), all, now).moved).toEqual([]); // 140 left
  });
  it("targets the kept issue's policy does not track, and follow-ups, end with the merged issue", () => {
    const timers = [first(0), startTimer("follow_up", 200 * M, 0, cal), resolution(0)];
    const r = mergeTimers(side([]), side(timers), { tracks: (m) => m === "resolution", resolutionPaused: false }, now);
    expect(r.moved).toEqual([2]);
    expect(r.merged.map((t) => t.state)).toEqual(["canceled", "canceled", "running"]);
  });
  it("each timer counts in its own calendar", () => {
    const at9 = at("2027-01-04T09:00:00Z"); // Monday
    const office: Calendar = [london];
    const slow = startTimer("first_response", 4 * H, at("2027-01-01T16:00:00Z"), office); // Friday 16:00 → Monday 12:00
    const quick = startTimer("first_response", 2 * H, at9, cal); // 11:00
    const r = mergeTimers(side([slow], { calendarFor: () => office }), side([quick]), all, at9);
    expect(r.moved).toEqual([0]);
    expect(r.kept[0]).toMatchObject({ state: "canceled", consumedMs: 1 * H });
    // A paused clock with 2 office hours left on Friday 16:00 is due Monday 10:00, after one due Sunday.
    const friday = at("2027-01-01T16:00:00Z");
    const held = pauseTimer(startTimer("resolution", 3 * H, friday - H, office), friday, office);
    const sunday = startTimer("resolution", 48 * H, friday, cal);
    expect(mergeTimers(side([sunday]), side([held], { calendarFor: () => office }), all, friday).moved).toEqual([]);
  });
});

describe("SLA urgency (T-402b pills and Breaching view)", () => {
  const at = Date.UTC(2026, 0, 5, 12);
  const iso = (ms: number) => new Date(at + ms).toISOString();
  const open = { status: "waiting_on_us" as const, firstResponseAt: null };
  it("a breach counts only while what it measured is still owed", () => {
    expect(breachOutstanding("first_response", open)).toBe(true);
    expect(breachOutstanding("first_response", { ...open, firstResponseAt: iso(0) })).toBe(false);
    expect(breachOutstanding("next_response", { ...open, status: "triage" })).toBe(true);
    expect(breachOutstanding("next_response", { ...open, status: "waiting_on_customer" })).toBe(false);
    expect(breachOutstanding("follow_up", { ...open, status: "blocked" })).toBe(true);
    expect(breachOutstanding("follow_up", open)).toBe(false);
    expect(breachOutstanding("resolution", { ...open, status: "waiting_on_customer" })).toBe(true);
    expect(breachOutstanding("resolution", { ...open, status: "resolved" })).toBe(false);
  });
  it("orders breached > at risk > running > paused, and points at the target due first", () => {
    const run = (metric: "first_response" | "resolution", dueIn: number, warned = false) => ({ metric, state: "running" as const, due_at: iso(dueIn), warned });
    expect(slaUrgency([], open, at)).toBeNull();
    expect(slaUrgency([{ metric: "resolution", state: "achieved", due_at: null, warned: false }], open, at)).toBeNull();
    expect(slaUrgency([{ metric: "resolution", state: "paused", due_at: null, warned: false }], open, at)?.level).toBe("paused");
    expect(slaUrgency([run("resolution", 9e6), run("first_response", 6e5)], open, at)).toMatchObject({ level: "running", target: { metric: "first_response" } });
    expect(slaUrgency([run("resolution", 9e6, true), run("first_response", 6e5)], open, at)).toMatchObject({ level: "at_risk", target: { metric: "resolution" } });
    expect(slaUrgency([run("first_response", -1)], open, at)?.level).toBe("at_risk"); // overdue before the checker ran
    expect(slaUrgency([run("resolution", 9e6), { metric: "first_response", state: "breached", due_at: null, warned: true }], open, at)?.level).toBe("breached");
    expect(slaUrgency([run("resolution", 9e6), { metric: "first_response", state: "breached", due_at: null, warned: true }], { ...open, firstResponseAt: iso(0) }, at)?.level).toBe("running");
  });
});
