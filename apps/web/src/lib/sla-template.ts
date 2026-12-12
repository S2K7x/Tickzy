import { WEEKDAYS, type BusinessSchedule, type Weekday } from "@tickzy/shared/sla";
import { browserTimeZone, checkDraft, newDraft, type PreviewTarget, type ScheduleDraft } from "./business-hours.ts";
import { checkPolicyDraft, newPolicyDraft, type PolicyDraft } from "./sla-policies.ts";

/**
 * Onboarding step 5 (T-403b-2, UX S11, FR-5.1/5.2): the default SLA template — one business-hours schedule and one
 * catch-all policy whose targets count in it, created in one go. Pure helpers only: the template becomes the same
 * schedule and policy drafts the Settings pages edit, so validation and request bodies are not duplicated.
 */
export interface SlaTemplate {
  scheduleName: string;
  policyName: string;
  timezone: string;
  /** Open days; each open day has the same hours. */
  days: Weekday[];
  start: string;
  /** "00:00" = midnight at the end of the day (as in Settings › Business hours). */
  end: string;
  firstResponseHours: string;
  resolutionHours: string;
}

/** Monday to Friday 09:00–17:00 in the admin's time zone; first reply within 4 business hours, resolved within 24 (three working days). */
export function newSlaTemplate(timezone = browserTimeZone()): SlaTemplate {
  return {
    scheduleName: "Support hours",
    policyName: "Standard",
    timezone,
    days: ["mon", "tue", "wed", "thu", "fri"],
    start: "09:00",
    end: "17:00",
    firstResponseHours: "4",
    resolutionHours: "24",
  };
}

export function templateSchedule(t: SlaTemplate): ScheduleDraft {
  const base = newDraft(t.timezone);
  const weekly = Object.fromEntries(WEEKDAYS.map((d) => [d, t.days.includes(d) ? [{ start: t.start, end: t.end }] : []])) as ScheduleDraft["weekly"];
  return { ...base, name: t.scheduleName, weekly };
}

/** The catch-all policy: first response and resolution in hours, both counted in `scheduleId`; resolution pauses while waiting on the customer. */
export function templatePolicy(t: SlaTemplate, scheduleId: string): PolicyDraft {
  const p = newPolicyDraft([scheduleId]);
  return {
    ...p,
    name: t.policyName,
    targets: {
      ...p.targets,
      first_response: { on: true, amount: t.firstResponseHours.trim(), unit: "hours", scheduleIds: [scheduleId] },
      resolution: { on: true, amount: t.resolutionHours.trim(), unit: "hours", scheduleIds: [scheduleId] },
    },
  };
}

const hoursLabel = (amount: string) => `${amount.trim()} business hour${Number(amount) === 1 ? "" : "s"}`;

/** Problems in plain words (empty = valid), the schedule definition for the preview, and the template's targets to preview. */
export function checkTemplate(t: SlaTemplate): { problems: string[]; definition: BusinessSchedule | null; targets: PreviewTarget[] } {
  const schedule = checkDraft(templateSchedule(t));
  // With no open day the schedule's own rule ("open at least one hour a week") says it less clearly.
  const problems = t.days.length ? [...schedule.problems] : [...schedule.problems.filter((p) => p !== "Open at least one hour a week."), "Choose at least one open day."];
  problems.push(...checkPolicyDraft(templatePolicy(t, "bsc_template")));
  const targets: PreviewTarget[] = [];
  for (const [label, amount] of [["First response", t.firstResponseHours], ["Resolution", t.resolutionHours]] as const) {
    const n = Number(amount.trim());
    if (amount.trim() && Number.isFinite(n) && n > 0) targets.push({ label: `${label} (${hoursLabel(amount)})`, minutes: Math.round(n * 60) });
  }
  return { problems: [...new Set(problems)], definition: schedule.definition, targets };
}
