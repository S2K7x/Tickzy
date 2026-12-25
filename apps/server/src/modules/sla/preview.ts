import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { AppError, STATUS_CATEGORIES, type StatusCategory } from "@tickzy/shared";
import { isFinished, replaySla, settle, SLA_METRICS, type SlaEvent, type SlaMetric, type SlaPolicyTargets, type SlaTimer } from "@tickzy/shared/sla";
import { schema, withWorkspace, type Db, type Tx } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";
import { issueKey } from "../issues/domain.ts";
import { calendarOf, loadSchedules, policyMatches } from "./engine.ts";
import { checkAccounts, checkSchedules, PolicyInput } from "./service.ts";
import { isTurn, turnAt } from "../issues/undelivered.ts";

/**
 * SLA policy preview on recent issues (T-403b, FR-5.2 "preview on recent issues", UX W8). Read-only: for the workspace's
 * latest issues it answers, for a draft policy placed at a position in the evaluation order, (1) which policy would
 * apply to each issue today — the draft, an earlier/later policy, or none — and (2) for issues the draft would take,
 * what its targets would have done: the issue's real timeline (creation, public customer messages, public team replies,
 * status changes) replayed through the same pure engine the live timers use (ADR-045), with the draft's schedules.
 * Running timers are settled at `now`, so a deadline already passed counts as missed. Nothing is written.
 */
export const PREVIEW_ISSUES = 50;
const PolicyRef = z.string().regex(/^slp_[0-9A-HJKMNP-TV-Z]{26}$/);
export const PreviewInput = z.object({
  policy: PolicyInput,
  /** The stored policy this draft edits: it is left out of the order and the draft takes its place. */
  replaces: PolicyRef.optional(),
  /** Index in the evaluation order of the active policies (after removing `replaces`); default: its current place, or last. */
  position: z.number().int().min(0).max(200).optional(),
}).strict();

export type Outcome = "met" | "missed" | "running" | "paused" | "canceled";
/** `due_at`: the running deadline, or the first deadline that was missed. `finished_at`: when the latest timer ended (met = when it was met). */
export interface MetricOutcome { metric: SlaMetric; outcome: Outcome; due_at: string | null; finished_at: string | null; timers: number; missed: number }

const iso = (n: number | null): string | null => (n === null ? null : new Date(n).toISOString());

/** One metric's result over the issue's timers: any breach = missed; else the open one; else met; else canceled. */
export function outcomeOf(metric: SlaMetric, timers: readonly SlaTimer[]): MetricOutcome | null {
  const mine = timers.filter((t) => t.metric === metric);
  if (!mine.length) return null;
  const latest = mine[mine.length - 1]!;
  const breached = mine.filter((t) => t.state === "breached");
  const outcome: Outcome = breached.length ? "missed" : !isFinished(latest) ? (latest.state === "paused" ? "paused" : "running") : mine.some((t) => t.state === "achieved") ? "met" : "canceled";
  const due = breached.length ? breached[0]!.finishedAt : latest.state === "running" ? latest.dueAt : null;
  return { metric, outcome, due_at: iso(due), finished_at: iso(latest.finishedAt), timers: mine.length, missed: breached.length };
}

const isCategory = (v: unknown): v is StatusCategory => typeof v === "string" && (STATUS_CATEGORIES as readonly string[]).includes(v);

/** The issues' SLA events in time order (a status change caused by a message happens at the message's time, after it). */
async function timelines(tx: Tx, issues: readonly { id: string; createdAt: Date; statusCategory: StatusCategory }[]): Promise<Map<string, SlaEvent[]>> {
  const ids = issues.map((i) => i.id);
  const [msgs, events] = await Promise.all([
    tx.select({ id: schema.messages.id, issueId: schema.messages.issueId, direction: schema.messages.direction, authorType: schema.messages.authorType, createdAt: schema.messages.createdAt, meta: schema.messages.meta, visibility: schema.messages.visibility, deliveryState: schema.messages.deliveryState })
      .from(schema.messages).where(and(inArray(schema.messages.issueId, ids), eq(schema.messages.visibility, "public"))),
    tx.select({ issueId: schema.issueEvents.issueId, type: schema.issueEvents.type, data: schema.issueEvents.data, createdAt: schema.issueEvents.createdAt, id: schema.issueEvents.id })
      .from(schema.issueEvents).where(and(inArray(schema.issueEvents.issueId, ids), inArray(schema.issueEvents.type, ["issue.created", "issue.status_changed"])))
      .orderBy(asc(schema.issueEvents.id)),
  ]);
  // A reply sent again caused two changes: those happened when they were recorded.
  const msgAt = new Map(msgs.filter((m) => !m.meta.retried_at).map((m) => [m.id, m.createdAt.getTime()]));
  type Keyed = { at: number; order: number; seq: number; event: SlaEvent };
  const byIssue = new Map<string, Keyed[]>(ids.map((id) => [id, []]));
  const initial = new Map<string, StatusCategory>();
  let seq = 0;
  for (const m of msgs) {
    if (!m.issueId || !isTurn(m)) continue; // automated mail is not a person waiting; an undelivered reply answered nobody
    const at = turnAt(m).getTime();
    if (m.direction === "in") {
      if (m.authorType !== "contact") continue;
      byIssue.get(m.issueId)?.push({ at, order: 0, seq: seq++, event: { type: "customer_message", at } });
    } else if (m.authorType === "member" || m.authorType === "ai") {
      byIssue.get(m.issueId)?.push({ at, order: 0, seq: seq++, event: { type: "team_reply", at } });
    }
  }
  for (const e of events) {
    if (e.type === "issue.created") {
      if (isCategory(e.data.category)) initial.set(e.issueId, e.data.category);
      continue;
    }
    const from = (e.data.from as { category?: unknown } | undefined)?.category;
    const to = (e.data.to as { category?: unknown } | undefined)?.category;
    if (!isCategory(from) || !isCategory(to) || from === to) continue;
    if (!initial.has(e.issueId)) initial.set(e.issueId, from);
    const caused = typeof e.data.message_id === "string" ? msgAt.get(e.data.message_id) : undefined;
    const at = caused ?? e.createdAt.getTime();
    byIssue.get(e.issueId)?.push({ at, order: 1, seq: seq++, event: { type: "status_changed", at, from, to } });
  }
  const out = new Map<string, SlaEvent[]>();
  for (const i of issues) {
    const created = i.createdAt.getTime();
    const rest = (byIssue.get(i.id) ?? []).filter((k) => k.at >= created).sort((a, b) => a.at - b.at || a.order - b.order || a.seq - b.seq);
    out.set(i.id, [{ type: "issue_created", at: created, status: initial.get(i.id) ?? i.statusCategory }, ...rest.map((k) => k.event)]);
  }
  return out;
}

export function createSlaPreview(db: Db) {
  return (ctx: MemberContext, input: z.infer<typeof PreviewInput>, now = new Date()) => withWorkspace(db, ctx, async (tx) => {
    const draft = input.policy;
    await checkSchedules(tx, draft.targets);
    await checkAccounts(tx, draft.conditions);
    const active = await tx.select().from(schema.slaPolicies).where(isNull(schema.slaPolicies.archivedAt)).orderBy(asc(schema.slaPolicies.position), asc(schema.slaPolicies.id));
    if (input.replaces && !active.some((p) => p.id === input.replaces)) throw new AppError("not_found", "SLA policy not found");
    const others = active.filter((p) => p.id !== input.replaces);
    const at = Math.min(input.position ?? (input.replaces ? active.findIndex((p) => p.id === input.replaces) : others.length), others.length);
    type Entry = { kind: "draft" } | { kind: "policy"; row: (typeof active)[number] };
    const order: Entry[] = others.map((row) => ({ kind: "policy" as const, row }));
    order.splice(at, 0, { kind: "draft" });

    const issues = await tx.select({
      id: schema.issues.id, number: schema.issues.number, title: schema.issues.title, priority: schema.issues.priority, channelKind: schema.issues.channelKind,
      accountId: schema.issues.accountId, statusCategory: schema.issues.statusCategory, createdAt: schema.issues.createdAt,
      accountName: schema.accounts.name, tier: schema.accounts.tier,
    }).from(schema.issues).leftJoin(schema.accounts, eq(schema.accounts.id, schema.issues.accountId))
      .where(isNull(schema.issues.mergedIntoIssueId)) // a merged issue's conversation is on another one (ADR-055)
      .orderBy(desc(schema.issues.createdAt), desc(schema.issues.id)).limit(PREVIEW_ISSUES);
    const [w] = await tx.select({ p: schema.workspaces.issuePrefix }).from(schema.workspaces).limit(1);

    // The draft is previewed as enabled (that's what the admin is deciding); other policies count only when enabled.
    const matchOf = (i: (typeof issues)[number]): Entry | null =>
      order.find((e) => (e.kind === "draft" ? policyMatches(draft.conditions, i, i.tier) : e.row.enabled && policyMatches(e.row.conditions, i, i.tier))) ?? null;
    const matches = issues.map((i) => ({ issue: i, match: matchOf(i) }));
    const taken = matches.filter((m) => m.match?.kind === "draft").map((m) => m.issue);

    const schedules = await loadSchedules(tx, SLA_METRICS.flatMap((m) => draft.targets[m]?.schedule_ids ?? []));
    const targets: SlaPolicyTargets = {
      targets: Object.fromEntries(SLA_METRICS.flatMap((m) => {
        const t = draft.targets[m];
        return t ? [[m, { minutes: t.minutes, calendar: calendarOf(t.schedule_ids, schedules) }]] : [];
      })) as SlaPolicyTargets["targets"],
      pauseResolutionIn: draft.pause_resolution_in,
    };
    const lines = taken.length ? await timelines(tx, taken) : new Map<string, SlaEvent[]>();
    const nowMs = now.getTime();

    const summary = { issues: issues.length, matched: taken.length, other_policy: 0, no_policy: 0, met: 0, missed: 0, running: 0 };
    const data = matches.map(({ issue: i, match }) => {
      let outcomes: MetricOutcome[] = [];
      if (match?.kind === "draft") {
        const events = (lines.get(i.id) ?? []).filter((e) => e.at <= nowMs);
        const timers = replaySla(events, targets).timers.map((t) => settle(t, nowMs));
        outcomes = SLA_METRICS.map((m) => outcomeOf(m, timers)).filter((o): o is MetricOutcome => o !== null);
        // Per issue: missed if any target was missed; else in progress if one still runs; else met if one was met.
        if (outcomes.some((o) => o.outcome === "missed")) summary.missed++;
        else if (outcomes.some((o) => o.outcome === "running" || o.outcome === "paused")) summary.running++;
        else if (outcomes.some((o) => o.outcome === "met")) summary.met++;
      } else if (match) summary.other_policy++;
      else summary.no_policy++;
      return {
        id: i.id, key: issueKey(w!.p, i.number), title: i.title, priority: i.priority, channel: i.channelKind, status_category: i.statusCategory,
        account: i.accountId ? { id: i.accountId, name: i.accountName ?? "", tier: i.tier } : null, created_at: i.createdAt.toISOString(),
        match: !match ? { kind: "none" as const } : match.kind === "draft" ? { kind: "draft" as const } : { kind: "policy" as const, id: match.row.id, name: match.row.name },
        outcomes,
      };
    });
    return { position: at, summary, data };
  });
}
