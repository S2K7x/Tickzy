import { useMutation, useQuery, useQueryClient, useInfiniteQuery } from "@tanstack/react-query";
import type { Priority, StatusCategory } from "@tickzy/shared/lifecycle";
import type { SlackSender } from "./slack.ts";
import { api } from "./api.ts";
import { pollUnlessLive } from "./realtime.ts";
import { SYSTEM_VIEWS, type SystemViewId } from "@tickzy/shared/views";
import { SLA_METRIC_LABEL, type SlaMetric } from "@tickzy/shared/sla";

/** Issues API client (api-spec §1, T-204/T-205). */
export interface Issue {
  id: string; key: string; number: number; title: string;
  status: { category: StatusCategory; id: string; name: string };
  priority: Priority;
  assignee: { membership_id: string; user_id: string; name: string; email: string } | null;
  team_id: string | null;
  account: { id: string; name: string; tier: string | null } | null;
  requester: { id: string; name: string } | null;
  channel: "slack" | "email" | "widget" | "api" | "ui";
  product_area: string | null;
  labels: { id: string; name: string; color: string }[];
  fields: Record<string, unknown>;
  /** The latest timer of each SLA metric (ADR-046); empty when no SLA policy applies. */
  sla: IssueSla[];
  first_response_at: string | null; resolved_at: string | null;
  created_at: string; updated_at: string; version: number;
  /** The issue this one was merged into (ADR-055); its conversation continues there. */
  merged_into?: { id: string; key: string } | null;
}
export interface IssueSla {
  metric: SlaMetric; state: "running" | "paused" | "achieved" | "breached" | "canceled";
  due_at: string | null; warn_at: string | null; warned: boolean; started_at: string; finished_at: string | null; target_minutes: number; consumed_ms: number;
}
export interface TimelineMessage {
  kind: "message"; id: string; created_at: string;
  message: { id: string; conversation_id?: string; visibility: "public" | "internal"; direction: "in" | "out"; author: { type: string; id: string | null; name: string | null }; body: { text: string; ast?: unknown }; source: string; delivery_state: string | null;
    /** Channel facts (email): subject, sender_verified, automated_reason, spam, thread_unverified, attachments. */
    meta?: MessageMeta;
    /** Files of the message (ADR-036); links are short-lived and present only when the file is safe to serve. */
    attachments?: Attachment[] };
}
export type AttachmentState = "importing" | "pending" | "clean" | "infected" | "error" | "unscanned" | "not_stored";
export interface Attachment {
  id: string; name: string; size: number; declared_type: string; inline: boolean; content_id: string | null;
  state: AttachmentState; detail: string | null; download_url: string | null; inline_url: string | null;
}
export interface MessageMeta {
  subject?: string; sender_verified?: boolean; automated?: boolean; automated_reason?: string; spam?: boolean; thread_unverified?: boolean;
  attachments?: { name: string; type: string; size: number; inline: boolean }[]; attachments_imported?: boolean;
  /** Outbound (T-303a): why the channel did not deliver the reply; when the receiving mail server accepted it. */
  delivery_error?: string; delivered_at?: string;
  /** The email provider sends nothing to this address until an admin unblocks it (ADR-058). */
  blocked_recipient?: string; recipient_unblocked_at?: string;
  /** The customer reported the email as spam: it did arrive. */
  spam_complaint?: boolean;
  /** Remote images removed from a formatted email (tracking / IP leak, ADR-035). */
  images_blocked?: number;
  /** Why the text is gone: its Slack workspace was disconnected (ADR-044), or the person asked to be forgotten (ADR-064). */
  erased?: "slack_disconnected" | "contact_erased";
  /** The Slack thread the message belongs to (ADR-054). */
  slack_thread_ts?: string;
  /** Who posted our reply in Slack: the agent themselves or the Tickzy app, and why not the agent (ADR-056). */
  slack_sender?: SlackSender;
}
export interface TimelineEvent {
  kind: "event"; id: string; created_at: string;
  event: { type: string; actor: { type: string; id: string | null }; data: Record<string, unknown> };
}
export type TimelineItem = TimelineMessage | TimelineEvent;

/** Inbox system views (ux-spec S2), defined once in @tickzy/shared/views (the server counts saved views with them). */
export const VIEWS = SYSTEM_VIEWS.map((v) => ({
  id: v.id, label: v.label,
  query: `${"assignee" in v ? `assignee=${v.assignee}&` : ""}status=${v.status.join(",")}${"sla" in v ? `&sla=${v.sla}` : ""}`,
}));
export type ViewId = SystemViewId;
/** The inbox opens sorted by SLA due (ux-spec S2); issues without a running SLA follow, most recently updated first. */
export const DEFAULT_SORT = "sla";
export const SORTS = [
  { id: "sla", label: "SLA due" },
  { id: "updated", label: "Recently updated" },
  { id: "newest", label: "Newest" },
  { id: "oldest", label: "Oldest" },
  { id: "priority", label: "Priority" },
] as const;
export type SortId = (typeof SORTS)[number]["id"];

export const STATUS_LABEL: Record<StatusCategory, string> = {
  triage: "Triage", waiting_on_us: "Waiting on us", waiting_on_customer: "Waiting on customer", blocked: "Blocked",
  resolved: "Resolved", closed: "Closed", ignored: "Ignored",
};
export const PRIORITY_LABEL: Record<Priority, string> = { urgent: "Urgent", high: "High", normal: "Normal", low: "Low" };

export const issuesKey = (ws: string | null) => ["issues", ws] as const;
const REFRESH_MS = 15_000; // polling fallback while the realtime socket is down (T-208)

export const CHANNEL_LABEL: Record<Issue["channel"], string> = { slack: "Slack", email: "Email", widget: "Chat", api: "API", ui: "Web" };
export const CHANNELS = Object.keys(CHANNEL_LABEL) as Issue["channel"][];

/** Filters on top of a view (T-209b). Lists are comma-separated, as in the URL and the API. */
export interface ListFilters {
  q?: string | undefined; priority?: string | undefined; channel?: string | undefined; team?: string | undefined; label?: string | undefined;
  account?: string | undefined;
}
const FILTER_KEYS = ["priority", "channel", "team", "label", "account"] as const;

/** Query string for a view plus filters and text search. */
export function listQuery(view: ViewId, sort: SortId, extra: ListFilters = {}): string {
  const q = VIEWS.find((v) => v.id === view)!.query;
  const filters = FILTER_KEYS.map((k) => (extra[k] ? `&${k}=${encodeURIComponent(extra[k])}` : "")).join("");
  return `${q}&sort=${sort}${filters}${extra.q ? `&q=${encodeURIComponent(extra.q)}` : ""}`;
}

export function useIssueList(ws: string | null, view: ViewId, sort: SortId, extra: ListFilters = {}) {
  const q = listQuery(view, sort, extra);
  return useInfiniteQuery({
    queryKey: [...issuesKey(ws), "list", q],
    queryFn: ({ pageParam }) => api<{ data: Issue[]; next_cursor: string | null }>(`/v1/issues?${q}&limit=50${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`, { workspaceId: ws }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
    enabled: !!ws,
    refetchInterval: pollUnlessLive(REFRESH_MS),
  });
}

export interface IssueStats {
  counts: { open: number; waiting_on_us: number; waiting_on_customer: number; mine: number | null; unassigned: number; breaching: number; done: number };
  kpis: {
    new_today: number; new_yesterday: number; waiting_on_us: number; avg_wait_seconds: number | null; waiting_on_customer: number;
    resolved_7d: number; resolved_prev_7d: number; median_first_response_seconds_7d: number | null;
  };
  series: { day: string; created: number; resolved: number; first_responses: number; customer_messages: number; team_replies: number }[];
}
/** Real counts and 14-day series (GET /v1/issues/stats). */
export function useIssueStats(ws: string | null) {
  return useQuery({
    queryKey: [...issuesKey(ws), "stats"],
    queryFn: () => api<IssueStats>("/v1/issues/stats", { workspaceId: ws }),
    enabled: !!ws,
    refetchInterval: pollUnlessLive(30_000),
  });
}
/** Count shown on a view tab, from stats. */
export function viewCount(stats: IssueStats | undefined, view: ViewId): number | null {
  if (!stats) return null;
  const c = stats.counts;
  return ({ open: c.open, "on-us": c.waiting_on_us, "on-customer": c.waiting_on_customer, mine: c.mine, unassigned: c.unassigned, breaching: c.breaching, done: c.done } as Record<ViewId, number | null>)[view];
}

/** "42s", "5 min", "3.2 h", "1.8 days" — durations in KPI captions. */
export function formatDuration(seconds: number | null): string {
  if (seconds === null) return "—";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  if (seconds < 86400) return `${(seconds / 3600).toFixed(1)} h`;
  return `${(seconds / 86400).toFixed(1)} days`;
}

export function useIssue(ws: string | null, ref: string | null) {
  return useQuery({
    queryKey: [...issuesKey(ws), "one", ref],
    queryFn: () => api<Issue>(`/v1/issues/${encodeURIComponent(ref!)}`, { workspaceId: ws }),
    enabled: !!ws && !!ref,
    refetchInterval: pollUnlessLive(REFRESH_MS),
  });
}

export function useTimeline(ws: string | null, ref: string | null) {
  return useQuery({
    queryKey: [...issuesKey(ws), "timeline", ref],
    queryFn: () => api<{ data: TimelineItem[]; truncated: boolean }>(`/v1/issues/${encodeURIComponent(ref!)}/timeline`, { workspaceId: ws }),
    enabled: !!ws && !!ref,
    refetchInterval: pollUnlessLive(REFRESH_MS),
  });
}

export interface IssuePatch {
  status?: StatusCategory; priority?: Priority; assignee_membership_id?: string | null; title?: string; team_id?: string | null; labels?: string[];
}

/**
 * Property changes (ux-spec §2.5): optimistic — the issue updates instantly and rolls back if the API refuses.
 */
export function useUpdateIssue(ws: string | null, ref: string) {
  const qc = useQueryClient();
  const key = [...issuesKey(ws), "one", ref];
  return useMutation({
    mutationFn: (patch: IssuePatch) => api<Issue>(`/v1/issues/${encodeURIComponent(ref)}`, { method: "PATCH", body: patch, workspaceId: ws }),
    onMutate: async (patch) => {
      await qc.cancelQueries({ queryKey: key });
      const previous = qc.getQueryData<Issue>(key);
      if (previous) {
        qc.setQueryData<Issue>(key, {
          ...previous,
          ...(patch.priority ? { priority: patch.priority } : {}),
          ...(patch.title ? { title: patch.title } : {}),
          ...(patch.status ? { status: { ...previous.status, category: patch.status, name: STATUS_LABEL[patch.status] } } : {}),
          ...(patch.team_id !== undefined ? { team_id: patch.team_id } : {}),
          ...(patch.labels ? { labels: previous.labels.filter((l) => patch.labels!.includes(l.id)) } : {}),
        });
      }
      return { previous };
    },
    onError: (_e, _p, ctx) => { if (ctx?.previous) qc.setQueryData(key, ctx.previous); },
    onSettled: () => qc.invalidateQueries({ queryKey: issuesKey(ws) }),
  });
}

/** One change applied to many issues (POST /v1/issues/bulk, FR-3.10). Each issue succeeds or fails on its own. */
export interface BulkChanges {
  status?: StatusCategory; priority?: Priority; assignee_membership_id?: string | null; team_id?: string | null; add_labels?: string[]; remove_labels?: string[];
}
export type BulkResult = { ref: string; ok: true; issue: Issue } | { ref: string; ok: false; error: { code: string; message: string } };
export function useBulkUpdate(ws: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { issues: string[]; changes: BulkChanges }) => api<{ results: BulkResult[] }>("/v1/issues/bulk", { method: "POST", body: v, workspaceId: ws }),
    onSettled: () => qc.invalidateQueries({ queryKey: issuesKey(ws) }),
  });
}

/** Channels whose replies actually reach the customer (an outbound adapter exists on the server, ADR-026). */
export function useDeliverableChannels(ws: string | null) {
  return useQuery({
    queryKey: ["channels-delivery", ws],
    queryFn: () => api<{ deliverable: string[] }>("/v1/channels/delivery", { workspaceId: ws }),
    enabled: !!ws,
    staleTime: 5 * 60_000,
  });
}
/** A conversation channel that needs a provider to deliver replies (api/ui conversations are read through the API). */
export const isProviderChannel = (channel: string) => channel === "slack" || channel === "email" || channel === "widget";

export function usePostMessage(ws: string | null, ref: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (m: { body: string; visibility: "public" | "internal"; conversation_id?: string }) => api(`/v1/issues/${encodeURIComponent(ref)}/messages`, { method: "POST", body: m, workspaceId: ws }),
    onSuccess: () => qc.invalidateQueries({ queryKey: issuesKey(ws) }),
  });
}

/** Sends a failed reply again (FR-2.4), or has the email provider unblock its address (admins, ADR-058). */
export function useFailedReply(ws: string | null, messageId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (action: "retry" | "unblock-recipient") => api(`/v1/messages/${encodeURIComponent(messageId)}/${action}`, { method: "POST", workspaceId: ws }),
    onSettled: () => qc.invalidateQueries({ queryKey: issuesKey(ws) }),
  });
}

export function useCreateIssue(ws: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { title: string; priority: Priority }) => api<Issue>("/v1/issues", { method: "POST", body: input, workspaceId: ws }),
    onSuccess: () => qc.invalidateQueries({ queryKey: issuesKey(ws) }),
  });
}

/** The AI summary of a conversation (T-503a, ADR-061): for the team only, it can contain internal notes. */
export interface IssueSummary {
  available: boolean;
  summary: { id: string; text: string; open_points: string[]; created_at: string; messages_read: number; messages_total: number; includes_notes: boolean; up_to_date: boolean } | null;
}
const summaryKey = (ws: string | null, ref: string) => [...issuesKey(ws), "summary", ref];
export function useIssueSummary(ws: string | null, ref: string) {
  return useQuery({
    queryKey: summaryKey(ws, ref),
    queryFn: () => api<IssueSummary>(`/v1/issues/${encodeURIComponent(ref)}/ai/summary`, { workspaceId: ws }),
    enabled: !!ws,
    refetchInterval: pollUnlessLive(REFRESH_MS),
  });
}
export function useSummarise(ws: string | null, ref: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<IssueSummary>(`/v1/issues/${encodeURIComponent(ref)}/ai/summary`, { method: "POST", workspaceId: ws }),
    // An older read still under way must not replace the new summary.
    onSuccess: async (data) => { await qc.cancelQueries({ queryKey: summaryKey(ws, ref) }); qc.setQueryData(summaryKey(ws, ref), data); },
    onError: () => qc.invalidateQueries({ queryKey: summaryKey(ws, ref) }),
  });
}

/** A Slack thread grouped on an issue; `stays` says why it cannot become its own issue (null = it can, ADR-054). */
export interface IssueThread { message_id: string; author: string | null; text: string; created_at: string; messages: number; stays: "first" | "started_elsewhere" | "deleted" | null }
export function useIssueThreads(ws: string | null, ref: string) {
  return useQuery({
    queryKey: [...issuesKey(ws), "threads", ref],
    queryFn: () => api<{ data: IssueThread[] }>(`/v1/issues/${encodeURIComponent(ref)}/threads`, { workspaceId: ws }),
    enabled: !!ws,
  });
}
export function useSplitIssue(ws: string | null, ref: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { threads: string[]; title?: string }) => api<{ issue: Issue; original: Issue }>(`/v1/issues/${encodeURIComponent(ref)}/split`, { method: "POST", body: input, workspaceId: ws }),
    onSettled: () => qc.invalidateQueries({ queryKey: issuesKey(ws) }),
  });
}
/** Merges `issue` into `kept` (POST …/merge, ADR-055). */
export function useMergeIssues(ws: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ kept, issue }: { kept: string; issue: string }) => api<{ issue: Issue; merged: Issue }>(`/v1/issues/${encodeURIComponent(kept)}/merge`, { method: "POST", body: { issue }, workspaceId: ws }),
    onSettled: () => qc.invalidateQueries({ queryKey: issuesKey(ws) }),
  });
}

/** A conversation a reply can go to: after a merge an issue has several (ADR-055). */
export interface ReplyTarget { id: string; channel: string; name: string; text: string }
/** The customer conversations of an issue, the one the customer wrote in last first — the server's default (auto-replies do not count). */
export function replyTargets(items: readonly TimelineItem[]): ReplyTarget[] {
  const targets = new Map<string, ReplyTarget>();
  for (const item of items) {
    if (item.kind !== "message" || item.message.direction !== "in" || !item.message.conversation_id || item.message.meta?.automated) continue;
    const m = item.message;
    targets.delete(m.conversation_id!); // re-inserted: the map ends with the latest
    targets.set(m.conversation_id!, { id: m.conversation_id!, channel: m.source, name: m.author.name || "Customer", text: m.body.text });
  }
  return [...targets.values()].reverse();
}

/** Whether several Slack threads were grouped in one conversation, so there is something to split (merged conversations are not). */
export function hasSeveralThreads(items: readonly TimelineItem[]): boolean {
  const first = new Map<string | undefined, string>();
  return items.some((i) => {
    const ts = i.kind === "message" && i.message.visibility === "public" ? i.message.meta?.slack_thread_ts : undefined;
    if (i.kind !== "message" || !ts) return false;
    if (!first.has(i.message.conversation_id)) first.set(i.message.conversation_id, ts);
    return first.get(i.message.conversation_id) !== ts;
  });
}

/** Short relative time for lists ("now", "5m", "3h", "2d", then a date). */
export function relativeTime(iso: string, now: Date = new Date()): string {
  const s = Math.max(0, (now.getTime() - Date.parse(iso)) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** SLA metric names (ADR-045). */
export { SLA_METRIC_LABEL };

/** Human sentence for a timeline event — every automatic change says why (ux-spec §2.5). */
const REASONS: Record<string, string> = {
  team_replied: "the team replied", customer_replied: "the customer replied", reopened_by_customer: "the customer wrote again", manual: "",
  auto_close: "it stayed resolved for 7 days",
  split: "messages moved to another issue",
  merge: "issues were merged",
  reply_undelivered: "a reply did not reach the customer",
};
export function describeEvent(e: TimelineEvent["event"], names: { member: (membershipId: string) => string | null }): string {
  const d = e.data as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  switch (e.type) {
    case "issue.created": return "Issue created";
    case "issue.status_changed": {
      const to = STATUS_LABEL[d.to?.category as StatusCategory] ?? d.to?.category;
      const why = REASONS[d.reason] ?? d.reason;
      return why ? `Status → ${to} · automatically, because ${why}` : `Status → ${to}`;
    }
    case "issue.assigned": {
      if (!d.to) return "Unassigned";
      const who = `Assigned to ${names.member(d.to) ?? "a teammate"}`;
      return d.automation === "round_robin" ? `${who} · automatically, by the team's round-robin` : who;
    }
    case "issue.updated": {
      const parts = Object.entries(d.changes ?? {}).map(([k, v]) => {
        const c = v as { to: unknown };
        if (k === "priority") return `priority → ${PRIORITY_LABEL[c.to as Priority] ?? c.to}`;
        if (k === "title") return "title changed";
        return `${k.replace(/_/g, " ")} changed`;
      });
      if (e.actor.type === "ai") return `AI set ${parts.map((p) => p.replace(/ changed$/, "")).join(", ")} · automatically, from the customer's message`;
      return parts.length ? `Updated ${parts.join(", ")}` : "Updated";
    }
    case "issue.labels_changed": return e.actor.type === "ai" ? "AI set labels · automatically, from the customer's message" : "Labels changed";
    case "issue.followup_of": return `Follow-up to ${d.key}`;
    case "issue.followup_opened": return `Customer wrote again — follow-up ${d.key} opened`;
    case "issue.split_from": return `Split from ${d.key}`;
    case "issue.split_to": return `${d.messages} message${d.messages === 1 ? "" : "s"} moved to a new issue, ${d.key}`;
    case "issue.merged_from": return `${d.key} was merged into this issue (${d.messages} message${d.messages === 1 ? "" : "s"})`;
    case "issue.merged_into": return `Merged into ${d.key}`;
    case "issue.message_edited": return d.source === "slack" ? "A message was edited in Slack" : "A message was edited";
    case "issue.message_deleted": return d.source === "slack" ? "A message was deleted in Slack (its text was removed here too)" : "A message was deleted";
    case "sla.warning": return `SLA warning: ${SLA_METRIC_LABEL[d.metric as string] ?? "target"} is due soon`;
    case "sla.breached": return `SLA breached: ${SLA_METRIC_LABEL[d.metric as string] ?? "target"} was due ${d.due_at ? new Date(d.due_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "earlier"}`;
    default: return e.type;
  }
}
