import { WEEKDAYS, type BusinessSchedule, type Weekday } from "@tickzy/shared/sla";
import { api } from "./api.ts";
import { browserTimeZone, checkDraft, DEFAULT_HOURS, draftToBody, type Schedule, type ScheduleDraft } from "./business-hours.ts";
import { formatTarget, MAX_MINUTES, METRIC_LABEL, type Policy, type PreviewResult } from "./sla-policies.ts";

/**
 * Onboarding step 5 (T-403b-2, UX S11): business hours and a default SLA policy from a template, saved in one request
 * (`POST /v1/sla/setup`) and previewed first (`POST /v1/sla/setup/preview`, the same writes rolled back). The templates
 * are starting points the admin edits before saving; Settings › Business hours / SLA policies refine them later.
 */
export const SETUP_METRICS = ["first_response", "next_response", "resolution"] as const;
export type SetupMetric = (typeof SETUP_METRICS)[number];

export interface SlaTemplate {
  id: "standard" | "fast" | "always";
  name: string;
  description: string;
  /** Hours per target. */
  hours: Record<SetupMetric, number>;
  businessHours: boolean;
}

/** Engineering defaults for founder review (no research figure yet): common B2B starting points, not promises. */
export const SLA_TEMPLATES: readonly SlaTemplate[] = [
  { id: "standard", name: "Standard", description: "Answer within half a working day; resolve within three working days.",
    hours: { first_response: 4, next_response: 8, resolution: 24 }, businessHours: true },
  { id: "fast", name: "Fast", description: "Answer within the hour; resolve within one working day.",
    hours: { first_response: 1, next_response: 4, resolution: 8 }, businessHours: true },
  { id: "always", name: "Around the clock", description: "For teams on call 24/7: nights and weekends count too.",
    hours: { first_response: 1, next_response: 4, resolution: 24 }, businessHours: false },
];

export interface SetupDraft {
  template: SlaTemplate["id"];
  scheduleName: string;
  timezone: string;
  days: Weekday[];
  opens: string;
  /** In the form 00:00 means midnight at the end of the day (as in Settings › Business hours). */
  closes: string;
  policyName: string;
  /** Hours as typed; blank = no target for that metric. */
  targets: Record<SetupMetric, string>;
  businessHours: boolean;
}

const WORKDAYS: Weekday[] = ["mon", "tue", "wed", "thu", "fri"];

export function newSetupDraft(template: SlaTemplate = SLA_TEMPLATES[0]!, timezone = browserTimeZone()): SetupDraft {
  return {
    scheduleName: "Business hours", timezone, days: [...WORKDAYS], opens: DEFAULT_HOURS.start, closes: DEFAULT_HOURS.end,
    policyName: "Default", ...templateValues(template),
  };
}

/** What choosing a template changes: the targets and whether they count in business hours (the hours stay as typed). */
export function templateValues(t: SlaTemplate): Pick<SetupDraft, "template" | "targets" | "businessHours"> {
  return { template: t.id, targets: Object.fromEntries(SETUP_METRICS.map((m) => [m, String(t.hours[m])])) as Record<SetupMetric, string>, businessHours: t.businessHours };
}

/** The business-hours part as a Settings draft, so it is checked and sent exactly like Settings › Business hours. */
export function scheduleDraftOf(d: SetupDraft): ScheduleDraft {
  const weekly = Object.fromEntries(WEEKDAYS.map((day) => [day, d.days.includes(day) ? [{ start: d.opens, end: d.closes }] : []])) as ScheduleDraft["weekly"];
  return { name: d.scheduleName, timezone: d.timezone, weekly, overrides: [] };
}

const minutesOf = (text: string): number => {
  const n = Number(text.trim().replace(",", "."));
  return text.trim() && Number.isFinite(n) ? n * 60 : NaN;
};

export interface SetupBody {
  schedule: { name: string } & BusinessSchedule;
  policy: { name: string; targets: Partial<Record<SetupMetric, { minutes: number; business_hours: boolean }>> };
}

export function setupBody(d: SetupDraft): SetupBody {
  return {
    schedule: draftToBody(scheduleDraftOf(d)),
    policy: {
      name: d.policyName.trim(),
      targets: Object.fromEntries(SETUP_METRICS.filter((m) => d.targets[m].trim()).map((m) => [m, { minutes: Math.round(minutesOf(d.targets[m])), business_hours: d.businessHours }])),
    },
  };
}

/** Problems in plain words (the server validates again), and the schedule for the preview when its part is valid. */
export function checkSetupDraft(d: SetupDraft): { problems: string[]; schedule: BusinessSchedule | null } {
  const checked = checkDraft(scheduleDraftOf(d));
  // Settings' wording, adapted to this form (one set of hours for every open day).
  const problems = checked.problems.map((p) => p === "Give the schedule a name." ? "Give the business hours a name."
    : p === "Open at least one hour a week." ? "Choose at least one open day."
    : p.replace(/^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), hours 1: /, "Opening hours: ").replace(" (split overnight hours at midnight)", ""));
  const name = d.policyName.trim();
  if (!name) problems.push("Give the policy a name.");
  else if (name.length > 80) problems.push("Keep the policy name to 80 characters.");
  const on = SETUP_METRICS.filter((m) => d.targets[m].trim());
  if (!on.length) problems.push("Set at least one target.");
  for (const m of on) {
    const minutes = minutesOf(d.targets[m]);
    if (!Number.isFinite(minutes)) problems.push(`${METRIC_LABEL[m]}: enter a number of hours.`);
    else if (Math.abs(minutes - Math.round(minutes)) > 1e-9) problems.push(`${METRIC_LABEL[m]}: use whole minutes (for example 0.5 for 30 minutes).`);
    else if (minutes < 1) problems.push(`${METRIC_LABEL[m]}: at least 1 minute.`);
    else if (minutes > MAX_MINUTES) problems.push(`${METRIC_LABEL[m]}: at most 366 days.`);
  }
  return { problems: [...new Set(problems)], schedule: checked.definition };
}

/** "First response 4 h · Next response 8 h · Resolution 24 h, in business hours". */
export function templateSummary(t: SlaTemplate): string {
  const text = SETUP_METRICS.map((m) => `${METRIC_LABEL[m]} ${formatTarget(t.hours[m] * 60)}`).join(" · ");
  return `${text}, ${t.businessHours ? "in business hours" : "around the clock"}`;
}

export const applySetup = (ws: string | null, body: SetupBody) =>
  api<{ schedule: Schedule; policy: Policy }>("/v1/sla/setup", { method: "POST", workspaceId: ws, body });
export const previewSetup = (ws: string | null, body: SetupBody) =>
  api<PreviewResult>("/v1/sla/setup/preview", { method: "POST", workspaceId: ws, body });
