import { useQuery } from "@tanstack/react-query";
import { SLA_METRICS, type SlaMetric } from "@tickzy/shared/sla";
import type { Priority, StatusCategory } from "@tickzy/shared/lifecycle";
import { api } from "./api.ts";
import { CHANNEL_LABEL, PRIORITY_LABEL, STATUS_LABEL, type Issue } from "./issues.ts";

/**
 * SLA policies (T-403b, FR-5.2, ADR-046): `/v1/sla/policies` plus the pure helpers the settings page uses. The first
 * enabled policy (by order) whose conditions all match an issue applies; each target counts in its schedules (none =
 * around the clock). The preview (`/v1/sla/policies/preview`) replays recent issues through a draft on the server.
 */
export type Channel = Issue["channel"];
export interface PolicyTarget { minutes: number; schedule_ids: string[] }
export interface PolicyConditions { priority?: Priority[]; channel?: Channel[]; tier?: string[]; account_ids?: string[] }
export interface Policy {
  id: string;
  name: string;
  position: number;
  enabled: boolean;
  conditions: PolicyConditions;
  targets: Partial<Record<SlaMetric, PolicyTarget>>;
  pause_resolution_in: StatusCategory[];
  warn_percent: number;
  archived: boolean;
  updated_at: string;
}

export const policiesKey = (ws: string | null) => ["sla-policies", ws] as const;
export function usePolicies(ws: string | null, enabled = true) {
  return useQuery({ queryKey: policiesKey(ws), queryFn: () => api<{ data: Policy[] }>("/v1/sla/policies", { workspaceId: ws }), enabled: !!ws && enabled });
}

export const METRIC_LABEL: Record<SlaMetric, string> = { first_response: "First response", next_response: "Next response", follow_up: "Follow-up", resolution: "Resolution" };
export const METRIC_HELP: Record<SlaMetric, string> = {
  first_response: "From the moment the issue opens until the team's first public reply.",
  next_response: "From each customer message (after the first reply) until the team answers.",
  follow_up: "While the issue is blocked: how often the team owes the customer an update.",
  resolution: "From the moment the issue opens until it is resolved. Pauses in the statuses you choose below.",
};
/** Statuses in which the resolution clock may pause (open categories only). */
export const PAUSABLE: readonly StatusCategory[] = ["triage", "waiting_on_us", "waiting_on_customer", "blocked"];
export const MAX_MINUTES = 366 * 24 * 60;

// ── Draft (what the form edits) ↔ API ─────────────────────────────────────────────────────────────────────────────
export type Unit = "minutes" | "hours";
export interface DraftTarget { on: boolean; amount: string; unit: Unit; scheduleIds: string[] }
export interface PolicyDraft {
  name: string;
  enabled: boolean;
  priority: Priority[];
  channel: Channel[];
  tiers: string;
  accountIds: string[];
  targets: Record<SlaMetric, DraftTarget>;
  pause: StatusCategory[];
  warn: string;
}

const targetFrom = (t: PolicyTarget | undefined, fallbackMinutes: number, fallbackSchedules: string[]): DraftTarget => {
  const minutes = t?.minutes ?? fallbackMinutes;
  return minutes % 60 === 0
    ? { on: !!t, amount: String(minutes / 60), unit: "hours", scheduleIds: t?.schedule_ids ?? fallbackSchedules }
    : { on: !!t, amount: String(minutes), unit: "minutes", scheduleIds: t?.schedule_ids ?? fallbackSchedules };
};
const DEFAULT_MINUTES: Record<SlaMetric, number> = { first_response: 240, next_response: 480, follow_up: 1440, resolution: 2880 };

/** A new policy: first response 4 h and resolution 48 h on (the common starting point), all issues, in `scheduleIds`. */
export function newPolicyDraft(scheduleIds: string[] = []): PolicyDraft {
  const targets = Object.fromEntries(SLA_METRICS.map((m) => [m, { ...targetFrom(undefined, DEFAULT_MINUTES[m], scheduleIds), on: m === "first_response" || m === "resolution" }])) as Record<SlaMetric, DraftTarget>;
  return { name: "", enabled: true, priority: [], channel: [], tiers: "", accountIds: [], targets, pause: ["waiting_on_customer"], warn: "80" };
}

export function policyDraftFrom(p: Policy): PolicyDraft {
  const anySchedules = SLA_METRICS.map((m) => p.targets[m]?.schedule_ids).find((s) => s && s.length) ?? [];
  return {
    name: p.name,
    enabled: p.enabled,
    priority: p.conditions.priority ?? [],
    channel: p.conditions.channel ?? [],
    tiers: (p.conditions.tier ?? []).join(", "),
    accountIds: p.conditions.account_ids ?? [],
    targets: Object.fromEntries(SLA_METRICS.map((m) => [m, targetFrom(p.targets[m], DEFAULT_MINUTES[m], anySchedules)])) as Record<SlaMetric, DraftTarget>,
    pause: p.pause_resolution_in,
    warn: String(p.warn_percent),
  };
}

export const parseTiers = (text: string) => [...new Set(text.split(",").map((t) => t.trim()).filter(Boolean))];
const minutesOf = (t: DraftTarget): number => {
  const n = Number(t.amount.trim());
  return Number.isFinite(n) ? Math.round(t.unit === "hours" ? n * 60 : n) : NaN;
};

export interface PolicyBody {
  name: string;
  enabled: boolean;
  conditions: PolicyConditions;
  targets: Partial<Record<SlaMetric, PolicyTarget>>;
  pause_resolution_in: StatusCategory[];
  warn_percent: number;
}

/** The request body; empty condition lists are left out (= any). */
export function policyDraftToBody(d: PolicyDraft): PolicyBody {
  const tiers = parseTiers(d.tiers);
  return {
    name: d.name.trim(),
    enabled: d.enabled,
    conditions: {
      ...(d.priority.length ? { priority: [...d.priority] } : {}),
      ...(d.channel.length ? { channel: [...d.channel] } : {}),
      ...(tiers.length ? { tier: tiers } : {}),
      ...(d.accountIds.length ? { account_ids: [...d.accountIds] } : {}),
    },
    targets: Object.fromEntries(SLA_METRICS.filter((m) => d.targets[m].on).map((m) => [m, { minutes: minutesOf(d.targets[m]), schedule_ids: [...d.targets[m].scheduleIds] }])),
    pause_resolution_in: PAUSABLE.filter((s) => d.pause.includes(s)),
    warn_percent: Number(d.warn),
  };
}

/** Problems in plain words (the server validates again). Empty = valid. Same limits as the API. */
export function checkPolicyDraft(d: PolicyDraft): string[] {
  const problems: string[] = [];
  const body = policyDraftToBody(d);
  if (!body.name) problems.push("Give the policy a name.");
  if (body.name.length > 80) problems.push("Keep the name to 80 characters.");
  const on = SLA_METRICS.filter((m) => d.targets[m].on);
  if (!on.length) problems.push("Turn on at least one target.");
  for (const m of on) {
    const minutes = minutesOf(d.targets[m]);
    if (!d.targets[m].amount.trim() || !Number.isFinite(minutes)) problems.push(`${METRIC_LABEL[m]}: enter a number.`);
    else if (minutes < 1) problems.push(`${METRIC_LABEL[m]}: at least 1 minute.`);
    else if (minutes > MAX_MINUTES) problems.push(`${METRIC_LABEL[m]}: at most 366 days.`);
    else if (Math.abs(Number(d.targets[m].amount) * (d.targets[m].unit === "hours" ? 60 : 1) - minutes) > 1e-9) problems.push(`${METRIC_LABEL[m]}: use whole minutes.`);
    if (d.targets[m].scheduleIds.length > 5) problems.push(`${METRIC_LABEL[m]}: at most 5 schedules.`);
  }
  const tiers = parseTiers(d.tiers);
  if (tiers.length > 20) problems.push("At most 20 tiers.");
  if (tiers.some((t) => t.length > 40)) problems.push("Keep each tier to 40 characters.");
  if (d.accountIds.length > 100) problems.push("At most 100 accounts.");
  const warn = Number(d.warn);
  if (!/^\d+$/.test(d.warn.trim()) || warn < 50 || warn > 99) problems.push("Warn at a whole percentage from 50 to 99.");
  return problems;
}

// ── Summaries ─────────────────────────────────────────────────────────────────────────────────────────────────────
/** 90 → "1 h 30 min", 2880 → "48 h", 45 → "45 min". */
export function formatTarget(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return `${m} min`;
  return m ? `${h} h ${m} min` : `${h} h`;
}

const list = (items: string[]) => (items.length <= 2 ? items.join(" or ") : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`);

/** "Priority Urgent or High · Channel Email · Tier enterprise · 2 accounts", or "Every issue". */
export function conditionsSummary(c: PolicyConditions): string {
  const parts: string[] = [];
  if (c.priority?.length) parts.push(`Priority ${list(c.priority.map((p) => PRIORITY_LABEL[p]))}`);
  if (c.channel?.length) parts.push(`Channel ${list(c.channel.map((ch) => CHANNEL_LABEL[ch]))}`);
  if (c.tier?.length) parts.push(`Tier ${list(c.tier)}`);
  if (c.account_ids?.length) parts.push(`${c.account_ids.length} account${c.account_ids.length === 1 ? "" : "s"}`);
  return parts.length ? parts.join(" · ") : "Every issue";
}

export const isCatchAll = (c: PolicyConditions) => !c.priority?.length && !c.channel?.length && !c.tier?.length && !c.account_ids?.length;

/** "First response 4 h · Resolution 48 h" (+ " (Support hours)" when every target uses the same schedules). */
export function targetsSummary(p: Pick<Policy, "targets">, scheduleName: (id: string) => string | undefined): string {
  const on = SLA_METRICS.filter((m) => p.targets[m]);
  const text = on.map((m) => `${METRIC_LABEL[m]} ${formatTarget(p.targets[m]!.minutes)}`).join(" · ");
  const keys = new Set(on.map((m) => p.targets[m]!.schedule_ids.join(",")));
  if (keys.size !== 1) return `${text} · schedules differ per target`;
  const ids = p.targets[on[0]!]!.schedule_ids;
  return ids.length ? `${text} · ${ids.map((id) => scheduleName(id) ?? "Archived schedule").join(" or ")}` : `${text} · around the clock`;
}

export const pauseSummary = (pause: readonly StatusCategory[]) => (pause.length ? `Resolution pauses in ${list(pause.map((s) => STATUS_LABEL[s]))}` : "Resolution never pauses");

/** Moves one id in an order (for Move up/down and drag and drop). */
export function moveId(ids: readonly string[], id: string, to: number): string[] {
  const from = ids.indexOf(id);
  if (from < 0) return [...ids];
  const out = ids.filter((x) => x !== id);
  out.splice(Math.max(0, Math.min(to, out.length)), 0, id);
  return out;
}

// ── Preview on recent issues ──────────────────────────────────────────────────────────────────────────────────────
export type Outcome = "met" | "missed" | "running" | "paused" | "canceled";
export interface PreviewRow {
  id: string;
  key: string;
  title: string;
  priority: Priority;
  channel: Channel;
  status_category: StatusCategory;
  created_at: string;
  account: { id: string; name: string; tier: string | null } | null;
  match: { kind: "draft" } | { kind: "none" } | { kind: "policy"; id: string; name: string };
  outcomes: { metric: SlaMetric; outcome: Outcome; due_at: string | null; finished_at: string | null; timers: number; missed: number }[];
}
export interface PreviewResult {
  position: number;
  summary: { issues: number; matched: number; other_policy: number; no_policy: number; met: number; missed: number; running: number };
  data: PreviewRow[];
}

export const previewPolicy = (ws: string | null, body: { policy: PolicyBody; replaces?: string; position?: number }) =>
  api<PreviewResult>("/v1/sla/policies/preview", { method: "POST", workspaceId: ws, body });

export const OUTCOME_LABEL: Record<Outcome, string> = { met: "Met", missed: "Missed", running: "Running", paused: "Paused", canceled: "Not needed" };

/** One sentence for the preview's result. */
export function previewSentence(s: PreviewResult["summary"]): string {
  if (!s.issues) return "There are no issues yet to preview on.";
  const head = `Of the latest ${s.issues} issue${s.issues === 1 ? "" : "s"}, this policy would apply to ${s.matched}.`;
  if (!s.matched) return head;
  const parts = [`${s.met} met every target`, `${s.missed} missed at least one`, `${s.running} still running`].filter((p) => !p.startsWith("0 "));
  return `${head} ${parts.length ? `${parts.join(", ")}.` : ""}`.trim();
}
