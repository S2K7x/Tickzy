import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { PRIORITIES, STATUS_CATEGORIES, canTransition, type Priority, type StatusCategory } from "@tickzy/shared/lifecycle";
import { useCurrentWorkspace, useSession } from "../lib/session.ts";
import { assignable, useMembers } from "../lib/members.ts";
import {
  DEFAULT_SORT, describeEvent, PRIORITY_LABEL, relativeTime, SORTS, STATUS_LABEL, useIssue, useIssueList, useIssueStats, usePostMessage, useTimeline, useFailedReply, useUpdateIssue, viewCount, VIEWS,
  CHANNEL_LABEL, hasSeveralThreads, isProviderChannel, replyTargets, useDeliverableChannels, type Issue, type MessageMeta, type SortId, type TimelineItem, type ViewId,
} from "../lib/issues.ts";
import { Avatar, ChannelBadge, PriorityDot, StatusChip } from "../components/issue-ui.tsx";
import { SlaPill, SlaTimers } from "../components/sla-ui.tsx";
import { btn, segmented } from "../components/ui.ts";
import { useShell } from "../components/AppShell.tsx";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useIssuePresence, type Viewer } from "../lib/realtime.ts";
import { useCreateLabel, useLabels, useTeams } from "../lib/taxonomy.ts";
import { SavedViewsBar } from "./inbox-views.tsx";
import type { SavedView } from "../lib/views.ts";
import { activeFilterCount, BulkBar, BulkSummary, FILTER_KEYS, FilterChips, FilterPanel, type QueueFilters } from "./inbox-tools.tsx";
import { errorMessage } from "../lib/api.ts";
import { FALLBACK_REASON, useMySlack } from "../lib/slack.ts";
import { MessageBody, shownImageIds } from "../components/MessageBody.tsx";
import { AttachmentList } from "../components/AttachmentList.tsx";
import { MergeIssuesDialog } from "../components/MergeIssuesDialog.tsx";
import { SplitIssueDialog } from "../components/SplitIssueDialog.tsx";
import { SummaryCard } from "../components/SummaryCard.tsx";
import { can, type Role } from "@tickzy/shared/permissions";

export interface InboxSearch extends QueueFilters { view?: ViewId; sort?: SortId; issue?: string; q?: string; saved?: string }

const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));

/** Inbox (ux-spec S2, T-209a): queue · conversation · details. URL holds view, sort and the open issue. */
export function Inbox({ defaultView = "open" }: { defaultView?: ViewId }) {
  const search = useSearch({ strict: false }) as InboxSearch;
  const navigate = useNavigate();
  const session = useSession();
  const { current } = useCurrentWorkspace(session.data);
  const ws = current?.workspace_id ?? null;
  const view = search.view ?? defaultView;
  const sort = search.sort ?? DEFAULT_SORT;
  const selected = search.issue ?? null;
  const q = search.q?.trim() || undefined;
  const filters: QueueFilters = Object.fromEntries(FILTER_KEYS.filter((k) => search[k]).map((k) => [k, search[k]]));
  const list = useIssueList(ws, view, sort, { q, ...filters });
  const stats = useIssueStats(ws);
  const issues = useMemo(() => list.data?.pages.flatMap((p) => p.data) ?? [], [list.data]);
  const composerRef = useRef<ComposerHandle>(null);
  const { openPalette } = useShell();

  // Virtualised queue (architecture §7: 500 issues render < 100 ms). Rows have variable height, so they are measured.
  const scrollRef = useRef<HTMLDivElement>(null);
  const virt = useVirtualizer({
    count: issues.length, getScrollElement: () => scrollRef.current, estimateSize: () => 96, overscan: 8,
    getItemKey: (n) => issues[n]!.id, initialRect: { width: 380, height: 800 },
  });
  const rendered = virt.getVirtualItems();
  const lastRendered = rendered.at(-1)?.index ?? -1;
  // Infinite scroll: fetch the next page as the end comes into view ("Load more" stays for keyboard/AT users).
  useEffect(() => {
    if (lastRendered >= issues.length - 5 && list.hasNextPage && !list.isFetchingNextPage) void list.fetchNextPage();
  }, [lastRendered, issues.length, list.hasNextPage, list.isFetchingNextPage, list]);
  // Keep the open issue in view when moving with j/k.
  const selectedIndex = issues.findIndex((i) => i.key === selected);
  useEffect(() => { if (selectedIndex >= 0) virt.scrollToIndex(selectedIndex, { align: "auto" }); }, [selectedIndex, virt]);

  const saved = search.saved;
  const go = (patch: Partial<InboxSearch>) => void navigate({ to: "/inbox", search: { view, sort, ...filters, ...(q ? { q } : {}), ...(saved ? { saved } : {}), ...(selected ? { issue: selected } : {}), ...patch } as never });
  // Opening a saved view replaces the whole queue state with what it stores (T-211).
  const openView = (v: SavedView) => void navigate({ to: "/inbox", search: { view: v.base, sort: v.sort, ...v.filters, saved: v.id } as never });
  const open = (key: string | undefined) => go({ issue: key });
  const setFilters = (f: QueueFilters) => go({ ...Object.fromEntries(FILTER_KEYS.map((k) => [k, f[k]])) });
  const [showFilters, setShowFilters] = useState(false);

  // Multi-select for bulk actions (FR-3.10). Cleared whenever the list itself changes (view, filters, search).
  const [checked, setChecked] = useState<string[]>([]);
  const [bulkSummary, setBulkSummary] = useState<{ ok: number; failed: { key: string; message: string }[] } | null>(null);
  const listKey = JSON.stringify([view, sort, q, filters]);
  useEffect(() => { setChecked([]); setBulkSummary(null); }, [listKey]);
  // The two selected issues as they were when the dialog opened: a live list update cannot swap them.
  const [merging, setMerging] = useState<readonly [Issue, Issue] | null>(null);
  const canWrite = !!current && can(current.role as Role, "issues:write");
  const pair = checked.length === 2 ? issues.filter((i) => checked.includes(i.id)) : [];
  const toggleChecked = (id: string) => { setBulkSummary(null); setChecked((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id])); };

  // Keyboard (ux-spec §2.5): j/k move, r reply, n note, e resolve, Esc back.
  const resolveRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      const idx = issues.findIndex((i) => i.key === selected);
      if (e.key === "j" || e.key === "k") {
        const next = issues[Math.min(issues.length - 1, Math.max(0, idx + (e.key === "j" ? 1 : -1)))] ?? issues[0];
        if (next) { e.preventDefault(); open(next.key); }
      } else if (selected && (e.key === "r" || e.key === "n")) {
        e.preventDefault();
        composerRef.current?.focus(e.key === "r" ? "public" : "internal");
      } else if (selected && (e.key === "a" || e.key === "s" || e.key === "p" || e.key === "l")) {
        e.preventDefault();
        openPalette(({ a: "assign", s: "status", p: "priority", l: "label" } as const)[e.key]);
      } else if (selected && e.key === "e") {
        e.preventDefault();
        resolveRef.current();
      } else if (e.key === "x" && idx >= 0) {
        e.preventDefault();
        toggleChecked(issues[idx]!.id);
      } else if (e.key === "Escape" && checked.length && !selected) {
        setChecked([]);
      } else if (e.key === "Escape" && selected) {
        open(undefined);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <div className="flex flex-col gap-3 md:h-full md:flex-row md:gap-0">
      {/* One page heading in every layout (on phones the queue, and its title, is hidden while an issue is open). */}
      <h1 className="sr-only">Inbox</h1>
      <section aria-label="Issue queue" className={`${selected ? "hidden md:flex" : "flex"} min-h-0 flex-col border-line md:w-[340px] md:shrink-0 md:border-r xl:w-[380px]`}>
        <div className="flex flex-col gap-2 border-b border-line px-4 pb-3 pt-4">
          <div className="flex items-center justify-between gap-2">
            <span aria-hidden="true" className="text-xl font-semibold tracking-tight">Inbox</span>
            <button type="button" aria-expanded={showFilters} aria-controls="queue-filters" onClick={() => setShowFilters((v) => !v)}
              className={`${btn.secondary} ${btn.sm} ml-auto`}>
              Filter{activeFilterCount(filters) > 0 && <><span aria-hidden="true" className="ml-1 rounded-full bg-primary px-1.5 text-[11px] text-primary-fg">{activeFilterCount(filters)}</span><span className="sr-only">, {activeFilterCount(filters)} active</span></>}
            </button>
            <label className="flex items-center gap-1.5 text-xs text-muted">
              <span>Sort</span>
              <select aria-label="Sort issues" value={sort} onChange={(e) => go({ sort: e.target.value as SortId })} className="h-8 rounded-lg border border-line bg-surface-2 px-2 text-xs text-fg">
                {SORTS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
              </select>
            </label>
          </div>
          <nav aria-label="Inbox views" className={segmented.bar}>
            {VIEWS.map((v) => {
              const n = viewCount(stats.data, v.id);
              return (
                // saved: undefined + explicitUndefined: a system tab is not "current" while a saved view is open.
                <Link key={v.id} to="/inbox" search={{ view: v.id, sort, ...filters, ...(q ? { q } : {}), saved: undefined } as never} activeOptions={{ explicitUndefined: true }}
                  aria-current={v.id === view && !saved ? "page" : undefined}
                  className={`${segmented.item} ${v.id === view && !saved ? segmented.active : ""}`}>
                  {v.label}{n !== null && <span className={segmented.count}>{n}</span>}
                </Link>
              );
            })}
          </nav>
          <SavedViewsBar ws={ws} role={current?.role} state={{ base: view, sort, filters: { ...filters, q } }} savedId={saved}
            onOpen={openView} onSaved={(v) => go({ saved: v.id })} onDeleted={() => go({ saved: undefined })} />
          {showFilters && <FilterPanel ws={ws} filters={filters} onChange={setFilters} />}
          <FilterChips ws={ws} filters={filters} onChange={setFilters} />
          {q && (
            <p className="m-0 flex items-center gap-2 text-[13px] text-muted">
              Results for “<span className="font-semibold text-fg">{q}</span>”
              <button type="button" onClick={() => go({ q: undefined })} className="font-semibold text-accent-fg">Clear</button>
            </p>
          )}
        </div>
        {checked.length > 0 && (
          <BulkBar ws={ws} selected={checked} issues={issues} onSelectAll={() => setChecked(issues.map((i) => i.id))} onClear={() => setChecked([])}
            onMerge={canWrite ? () => { if (pair.length === 2) setMerging([pair[0]!, pair[1]!]); } : undefined}
            onDone={(failed, summary) => { setChecked(failed); setBulkSummary(summary); }} />
        )}
        {merging && <MergeIssuesDialog ws={ws} issues={merging} onClose={() => setMerging(null)} onMerged={(kept) => { setMerging(null); setChecked([]); open(kept.key); }} />}
        <p role="status" className={bulkSummary ? "m-0 border-b border-line px-4 py-2 text-[12px]" : "sr-only"}>{bulkSummary && <BulkSummary summary={bulkSummary} />}</p>
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
          {list.isPending && <p role="status" className="m-0 p-4 text-sm text-muted">Loading issues…</p>}
          {list.isError && <p role="alert" className="m-0 p-4 text-sm text-danger">{errorMessage(list.error)}</p>}
          {list.isSuccess && issues.length === 0 && (
            <div className="p-6 text-center">
              <p className="m-0 text-sm font-semibold">Nothing here</p>
              <p className="m-0 mt-1 text-[13px] text-muted">{activeFilterCount(filters) > 0 ? "No issues match these filters. " : ""}No issues in “{VIEWS.find((v) => v.id === view)!.label}”. Channels (Slack, email) arrive in M3; until then create issues with “New issue” or the API.</p>
            </div>
          )}
          <ul aria-label="Issues" className="relative m-0 list-none p-0" style={{ height: virt.getTotalSize() }}>
            {rendered.map((v) => {
              const i = issues[v.index]!;
              return (
                <QueueRow key={i.id} issue={i} active={i.key === selected} checked={checked.includes(i.id)} selecting={checked.length > 0} onCheck={() => toggleChecked(i.id)}
                  measureRef={virt.measureElement} index={v.index} start={v.start} total={issues.length} />
              );
            })}
          </ul>
          {list.hasNextPage && (
            <div className="p-3">
              <button type="button" onClick={() => void list.fetchNextPage()} disabled={list.isFetchingNextPage} className="h-9 w-full rounded-lg border border-line bg-surface text-[13px] font-semibold text-fg disabled:opacity-60">
                {list.isFetchingNextPage ? "Loading…" : "Load more"}
              </button>
            </div>
          )}
        </div>
        <p className="m-0 hidden border-t border-line px-4 py-2 text-[11px] text-muted md:block"><kbd>j</kbd>/<kbd>k</kbd> move · <kbd>r</kbd> reply · <kbd>n</kbd> note · <kbd>e</kbd> resolve · <kbd>x</kbd> select · <kbd>Esc</kbd> close</p>
      </section>

      {selected ? (
        <IssueView key={selected} ws={ws} issueRef={selected} onBack={() => open(undefined)} composerRef={composerRef} resolveRef={resolveRef} />
      ) : (
        <div className="hidden flex-1 items-center justify-center p-8 text-center md:flex">
          <div>
            <p className="m-0 text-sm font-semibold">Select an issue</p>
            <p className="m-0 mt-1 text-[13px] text-muted">Press <kbd>j</kbd> to open the first one.</p>
          </div>
        </div>
      )}
    </div>
  );
}

function QueueRow({ issue: i, active, checked, selecting, onCheck, measureRef, index, start, total }: {
  issue: Issue; active: boolean; checked: boolean; selecting: boolean; onCheck: () => void;
  measureRef: (el: HTMLElement | null) => void; index: number; start: number; total: number;
}) {
  return (
    // Only visible rows are in the DOM: position in the whole list is exposed with aria-posinset/setsize.
    <li ref={measureRef} data-index={index} aria-posinset={index + 1} aria-setsize={total} style={{ transform: `translateY(${start}px)` }}
      className={`group absolute left-0 top-0 w-full border-b border-line ${checked ? "bg-accent-soft" : active ? "bg-surface-2 shadow-[inset_3px_0_0_var(--primary)]" : "hover:bg-surface-2/60"}`}>
      {/* Checkbox sits beside the link (not inside it); always visible while selecting or on touch screens. */}
      <input type="checkbox" checked={checked} onChange={onCheck} aria-label={`Select ${i.key}`}
        className={`absolute left-1.5 top-3.5 z-10 h-4 w-4 accent-[var(--primary)] ${selecting || checked ? "opacity-100" : "opacity-0 focus:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"}`} />
      <Link to="/inbox" search={((prev: InboxSearch) => ({ ...prev, issue: i.key })) as never}
        aria-current={active ? "true" : undefined}
        className="flex flex-col gap-1 py-3 pl-7 pr-4 text-fg no-underline">
        <span className="flex items-center gap-2 text-[12px] text-muted">
          <Avatar name={i.requester?.name || i.account?.name || i.key} size={20} />
          <span className="font-semibold text-fg">{i.account?.name ?? "No account"}</span>
          <PriorityDot priority={i.priority} />
          <span>{i.key}</span>
          <span className="ml-auto flex items-center gap-2"><SlaPill issue={i} />{relativeTime(i.updated_at)}</span>
        </span>
        <span className="line-clamp-2 text-sm font-medium">{i.title}</span>
        <span className="flex items-center gap-1.5">
          <StatusChip status={i.status} />
          <ChannelBadge channel={i.channel} />
          {i.assignee && <span className="min-w-0 truncate text-[11px] text-muted">→ {i.assignee.name || i.assignee.email}</span>}
        </span>
      </Link>
    </li>
  );
}

export interface ComposerHandle { focus(mode: "public" | "internal"): void }

function IssueView({ ws, issueRef, onBack, composerRef, resolveRef }: {
  ws: string | null; issueRef: string; onBack: () => void;
  composerRef: React.RefObject<ComposerHandle | null>; resolveRef: React.RefObject<() => void>;
}) {
  const issue = useIssue(ws, issueRef);
  const timeline = useTimeline(ws, issueRef);
  const members = useMembers(ws);
  const update = useUpdateIssue(ws, issueRef);
  const session = useSession();
  const { current } = useCurrentWorkspace(session.data);
  const [splitting, setSplitting] = useState(false);
  const presence = useIssuePresence(issue.data?.id ?? null, session.data?.user.id);
  const delivery = useDeliverableChannels(ws);
  // Replies on this issue's channel cannot reach the customer yet (no outbound adapter): say so on each one.
  const undeliverable = !!issue.data && isProviderChannel(issue.data.channel) && !!delivery.data && !delivery.data.deliverable.includes(issue.data.channel);
  const memberName = (id: string) => {
    const m = members.data?.data.find((x) => x.id === id);
    return m ? m.name || m.email : null;
  };
  const i = issue.data;
  resolveRef.current = () => { if (i && canTransition(i.status.category, "resolved")) update.mutate({ status: "resolved" }); };

  if (issue.isError) {
    return (
      <section className="flex flex-1 flex-col gap-2 p-6">
        <button type="button" onClick={onBack} className="self-start text-sm font-semibold text-accent-fg md:hidden">← Back</button>
        <p role="alert" className="m-0 text-sm text-danger">{errorMessage(issue.error)}</p>
      </section>
    );
  }
  if (!i) return <section className="flex-1 p-6"><p role="status" className="m-0 text-sm text-muted">Loading issue…</p></section>;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col xl:flex-row">
      <section aria-label="Conversation" className="flex min-h-[calc(100dvh-64px-96px)] min-w-0 flex-1 flex-col md:min-h-0">
        <header className="flex flex-col gap-1 border-b border-line px-4 py-3 md:px-6">
          <div className="flex items-center gap-2 text-[12px] text-muted">
            <button type="button" onClick={onBack} className="mr-1 text-sm font-semibold text-accent-fg md:hidden" aria-label="Back to the queue">←</button>
            <span className="shrink-0 whitespace-nowrap font-semibold">{i.key}</span><span>·</span><ChannelBadge channel={i.channel} />
            <span className="ml-auto flex min-w-0 items-center gap-2">
              <PresenceNote viewers={presence.others} />
              {i.status.category !== "closed" && !!current && can(current.role as Role, "issues:write") && hasSeveralThreads(timeline.data?.data ?? []) && (
                <button type="button" onClick={() => setSplitting(true)} title="Move Slack threads to a new issue" className={`${btn.secondary} ${btn.sm}`}>Split</button>
              )}
              {canTransition(i.status.category, "resolved") && (
                <button type="button" onClick={() => update.mutate({ status: "resolved" })} title="Resolve (e)" className={`${btn.primary} ${btn.sm}`}>Resolve</button>
              )}
            </span>
          </div>
          <h2 className="m-0 text-lg font-semibold leading-snug">{i.title}</h2>
        </header>
        <div className="xl:hidden"><Details issue={i} ws={ws} update={update} memberName={memberName} collapsible /></div>
        <SummaryCard key={issueRef} ws={ws} issueRef={issueRef} messages={(timeline.data?.data ?? []).filter((x) => x.kind === "message").length} canAsk={!!current && can(current.role as Role, "issues:reply")} />
        {/* Focusable: a long timeline scrolls here and keyboard users must be able to scroll it (WCAG 2.1.1). */}
        <ol aria-label="Timeline" tabIndex={0} className="m-0 flex min-h-0 flex-1 list-none flex-col gap-3 overflow-y-auto px-4 py-4 outline-none focus-visible:ring-2 focus-visible:ring-primary md:px-6">
          {timeline.isPending && <li role="status" className="text-sm text-muted">Loading conversation…</li>}
          {timeline.data?.data.map((item) => <TimelineRow key={`${item.kind}-${item.id}`} item={item} memberName={memberName} undeliverable={undeliverable} ws={ws} role={current?.role as Role | undefined} />)}
          {timeline.data?.truncated && <li className="text-xs text-muted">Older activity is not shown.</li>}
        </ol>
        {splitting && <SplitIssueDialog ws={ws} issue={i} onClose={() => setSplitting(false)} />}
        {i.merged_into ? (
          <p className="m-0 border-t border-line bg-surface-2 px-4 py-4 text-sm md:px-6">
            This issue was merged. The conversation continues on{" "}
            <Link to="/inbox" search={((prev: InboxSearch) => ({ ...prev, issue: i.merged_into!.key })) as never} className="font-semibold text-accent-fg">{i.merged_into.key}</Link>.
          </p>
        ) : <Composer ref={composerRef} ws={ws} issue={i} items={timeline.data?.data ?? []} onTyping={presence.onTyping} />}
      </section>
      <aside aria-label="Issue details" className="hidden w-[300px] shrink-0 overflow-y-auto border-l border-line xl:block">
        <Details issue={i} ws={ws} update={update} memberName={memberName} />
      </aside>
    </div>
  );
}

/** "Ben is viewing" / "Ben is typing…" — other teammates on this issue right now (FR-3.9 collision avoidance). */
function PresenceNote({ viewers }: { viewers: Viewer[] }) {
  if (viewers.length === 0) return null;
  const typing = viewers.filter((v) => v.state === "typing");
  const shown = typing.length > 0 ? typing : viewers;
  const short = (n: string) => (n.includes("@") ? n.slice(0, n.indexOf("@")) : n); // users without a name show their email
  const names = shown.length > 2 ? `${short(shown[0]!.name)} and ${shown.length - 1} others` : shown.map((v) => short(v.name)).join(" and ");
  const verb = typing.length > 0 ? (shown.length === 1 ? "is typing…" : "are typing…") : (shown.length === 1 ? "is viewing" : "are viewing");
  return (
    <span role="status" title={`${names} ${verb}`} className="flex min-w-0 max-w-[min(260px,45vw)] items-center gap-1.5 rounded-full border border-line px-2 py-0.5 text-[12px] text-muted">
      <span className="flex shrink-0 -space-x-1.5" aria-hidden="true">{viewers.slice(0, 3).map((v) => <Avatar key={v.user_id} name={v.name} size={20} />)}</span>
      <span className="truncate">{names} {verb}</span>
    </span>
  );
}

function TimelineRow({ item, memberName, undeliverable, ws, role }: { item: TimelineItem; memberName: (id: string) => string | null; undeliverable: boolean; ws: string | null; role: Role | undefined }) {
  if (item.kind === "event") {
    return (
      <li className="flex items-center gap-2 text-[12px] text-muted">
        <span className="h-px flex-1 bg-line" aria-hidden="true" />
        <span>{describeEvent(item.event, { member: memberName })} · {relativeTime(item.created_at)}</span>
        <span className="h-px flex-1 bg-line" aria-hidden="true" />
      </li>
    );
  }
  const m = item.message;
  const internal = m.visibility === "internal";
  const customer = m.direction === "in";
  return (
    <li className={`flex flex-col gap-1 ${customer ? "items-start" : "items-end"}`}>
      <span className="text-[12px] text-muted">
        <span className="font-semibold text-fg">{m.author.name ?? (customer ? "Customer" : "Team")}</span>
        {internal && <span className="ml-1.5 rounded bg-warn-soft px-1.5 py-px text-[11px] font-semibold text-warn">Internal note</span>}
        <span className="ml-1.5">{relativeTime(item.created_at)}</span>
        {m.delivery_state === "pending" && <span className="ml-1.5 text-muted">Sending…</span>}
        {m.delivery_state === "sent" && m.meta?.slack_sender?.as === "user" && <span className="ml-1.5">from their own Slack account</span>}
        {m.delivery_state === "failed" && <span className="ml-1.5 font-semibold text-danger">{m.meta?.spam_complaint ? "Marked as spam" : "Not delivered"}</span>}
        {undeliverable && !customer && !internal && m.delivery_state === null && (
          <span className="ml-1.5 font-semibold text-warn" title="This channel cannot deliver replies yet: the reply is saved on the issue but the customer did not receive it.">Not sent</span>
        )}
      </span>
      {m.meta?.erased ? (
        <p className="m-0 max-w-[85%] rounded-2xl border border-dashed border-line px-3.5 py-2.5 text-[13px] italic text-muted">
          {m.meta.erased === "contact_erased" ? "Removed: this conversation was with a person whose personal data was erased." : "Removed: this message came from Slack, and Slack data is erased after Slack is disconnected."}
        </p>
      ) : <>
      {m.meta && <MessageFlags meta={m.meta} />}
      <div className={`min-w-0 max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm [overflow-wrap:anywhere] ${internal ? "border border-dashed border-warn bg-warn-soft text-fg" : customer ? "border border-line bg-surface-2 text-fg" : "bg-primary text-primary-fg"}`}>
        <MessageBody text={m.body.text} ast={m.body.ast} attachments={m.attachments ?? []} />
      </div>
      <AttachmentList files={(m.attachments ?? []).filter((a) => !a.content_id || !shownImageIds(m.body.ast, m.attachments ?? []).has(a.content_id))} />
      </>}
      {m.delivery_state === "sent" && m.meta?.slack_sender?.fallback && (
        <p className="m-0 max-w-[85%] text-right text-[12px] text-muted">Sent by the Tickzy app with their name: {FALLBACK_REASON[m.meta.slack_sender.fallback]}.</p>
      )}
      {m.delivery_state === "failed" && m.meta?.delivery_error && (
        <p className="max-w-[85%] text-right text-[12px] text-danger">{m.meta.delivery_error}{m.meta.spam_complaint ? "" : " The customer did not receive this reply."}</p>
      )}
      {/* A reply marked as spam did arrive; an erased one has no text left to send. */}
      {m.delivery_state === "failed" && !internal && !undeliverable && !m.meta?.spam_complaint && !m.meta?.erased && !!role && can(role, "issues:reply") && (
        <FailedReplyActions ws={ws} id={item.id} meta={m.meta ?? {}} admin={can(role, "channels:manage")} />
      )}
    </li>
  );
}

/** What to do about a reply that did not arrive: send it again; for a blocked address, unblock it first (admins). */
function FailedReplyActions({ ws, id, meta, admin }: { ws: string | null; id: string; meta: MessageMeta; admin: boolean }) {
  const action = useFailedReply(ws, id);
  const blocked = meta.blocked_recipient;
  const running = action.isPending ? action.variables : null;
  return (
    <div className="flex max-w-[85%] flex-col items-end gap-1.5 text-right text-[12px] text-muted">
      {blocked && (
        <p className="m-0 [overflow-wrap:anywhere]">
          Our email provider stopped sending to {blocked}. {admin ? "If the address works again, unblock it, then send the reply again." : "If the address works again, an admin can unblock it."}
        </p>
      )}
      {!blocked && meta.recipient_unblocked_at && <p role="status" className="m-0">The address is no longer blocked. You can send the reply again.</p>}
      <div className="flex flex-wrap justify-end gap-2">
        {blocked && admin && (
          <button type="button" disabled={action.isPending} onClick={() => action.mutate("unblock-recipient")} className={`${btn.secondary} ${btn.sm}`}>{running === "unblock-recipient" ? "Unblocking…" : "Unblock address"}</button>
        )}
        <button type="button" disabled={action.isPending} onClick={() => action.mutate("retry")} className={`${btn.secondary} ${btn.sm}`}>{running === "retry" ? "Sending…" : "Send again"}</button>
      </div>
      {action.isError && <p role="alert" className="m-0 text-danger">{errorMessage(action.error)}</p>}
    </div>
  );
}

/**
 * What the agent must know about an inbound message before acting on it (threat model TM-6/TM-7, FR-2.7). Text, not
 * colour alone, carries the meaning; the title explains each flag.
 */
function MessageFlags({ meta }: { meta: MessageMeta }) {
  const chip = "rounded-full border px-2 py-px text-[11px] font-semibold";
  const files = meta.attachments_imported === false ? meta.attachments ?? [] : [];
  const flags = [
    meta.sender_verified === false && (
      <span key="unverified" className={`${chip} border-danger text-danger`} title="The sender's address could not be authenticated (no valid DKIM signature from their domain). Anyone can forge a From address — be careful with requests for payments, credentials or data.">
        Unverified sender
      </span>
    ),
    meta.thread_unverified && (
      <span key="thread" className={`${chip} border-line text-muted`} title="It replies to an earlier conversation, but because the sender is not verified it was kept separate.">
        Not added to the earlier thread
      </span>
    ),
    meta.automated && <span key="auto" className={`${chip} border-line text-muted`} title={`Automated mail (${meta.automated_reason ?? "auto-reply"}) — it did not reopen or change the issue.`}>Automated</span>,
    !!meta.images_blocked && (
      <span key="images" className={`${chip} border-line text-muted`} title="Images loaded from the sender's servers are not shown: opening them would tell the sender when and from where the email was read.">
        {meta.images_blocked} remote image{meta.images_blocked === 1 ? "" : "s"} not shown
      </span>
    ),
    meta.spam && <span key="spam" className={`${chip} border-warn text-warn`} title="The spam filter scored this message as likely spam.">Possible spam</span>,
    files.length > 0 && (
      <span key="files" className={`${chip} border-line text-muted`} title={files.map((f) => f.name).join(", ")}>
        {files.length} attachment{files.length === 1 ? "" : "s"} not imported yet
      </span>
    ),
  ].filter(Boolean);
  if (!flags.length) return null;
  return <span className="flex flex-wrap gap-1">{flags}</span>;
}

function Details({ issue: i, ws, update, memberName, collapsible }: {
  issue: Issue; ws: string | null; update: ReturnType<typeof useUpdateIssue>; memberName: (id: string) => string | null; collapsible?: boolean;
}) {
  const members = useMembers(ws);
  const closed = i.status.category === "closed";
  const select = "h-9 w-full rounded-lg border border-line bg-surface-2 px-2 text-[13px] text-fg disabled:opacity-60";
  const body = (
    <div className="flex flex-col gap-4 p-4">
      {update.isError && <p role="alert" className="m-0 text-[13px] text-danger">Couldn't save: {errorMessage(update.error)}</p>}
      <div className="flex flex-col gap-1 rounded-xl border border-line p-3">
        <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted">Account</span>
        {i.account ? (
          <span className="text-sm font-semibold">{i.account.name}{i.account.tier && <span className="ml-1.5 text-xs font-normal text-muted">{i.account.tier}</span>}</span>
        ) : <span className="text-sm text-muted">No account</span>}
        {i.requester && <span className="text-[13px] text-muted">Requester: {i.requester.name || "Unnamed contact"}</span>}
      </div>
      <SlaTimers issue={i} />
      <div className="flex flex-col gap-3">
        <label className="flex flex-col gap-1 text-[12px] font-semibold text-muted">
          Status
          <select className={select} value={i.status.category} disabled={closed}
            onChange={(e) => update.mutate({ status: e.target.value as StatusCategory })}>
            {STATUS_CATEGORIES.filter((c) => c === i.status.category || canTransition(i.status.category, c)).map((c) => <option key={c} value={c}>{STATUS_LABEL[c]}</option>)}
          </select>
          {closed && <span className="font-normal">{i.merged_into ? `Merged into ${i.merged_into.key}.` : "Closed issues can't be reopened; a customer follow-up opens a new issue."}</span>}
        </label>
        <label className="flex flex-col gap-1 text-[12px] font-semibold text-muted">
          Priority
          <select className={select} value={i.priority} onChange={(e) => update.mutate({ priority: e.target.value as Priority })}>
            {PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-[12px] font-semibold text-muted">
          Assignee
          <select className={select} value={i.assignee?.membership_id ?? ""} onChange={(e) => update.mutate({ assignee_membership_id: e.target.value || null })}>
            <option value="">Unassigned</option>
            {assignable(members.data?.data ?? []).map((m) => <option key={m.id} value={m.id}>{memberName(m.id)}</option>)}
          </select>
        </label>
        <TeamField issue={i} ws={ws} update={update} className={select} />
        <LabelsField issue={i} ws={ws} update={update} className={select} />
      </div>
    </div>
  );
  if (!collapsible) return body;
  return (
    <details className="border-b border-line">
      <summary className="cursor-pointer px-4 py-2 text-[13px] font-semibold text-muted md:px-6">Details · {i.status.name} · {PRIORITY_LABEL[i.priority]}{i.assignee ? ` · ${i.assignee.name || i.assignee.email}` : ""}</summary>
      {body}
    </details>
  );
}

function TeamField({ issue: i, ws, update, className }: { issue: Issue; ws: string | null; update: ReturnType<typeof useUpdateIssue>; className: string }) {
  const teams = useTeams(ws);
  const list = teams.data?.data ?? [];
  return (
    <label className="flex flex-col gap-1 text-[12px] font-semibold text-muted">
      Team
      <select className={className} value={i.team_id ?? ""} disabled={!list.length && !i.team_id} onChange={(e) => update.mutate({ team_id: e.target.value || null })}>
        <option value="">{list.length ? "No team" : "No teams yet"}</option>
        {list.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
      </select>
    </label>
  );
}

/** Labels: remove with ×, add from the workspace list, or create a new one inline (FR-3.3). */
function LabelsField({ issue: i, ws, update, className }: { issue: Issue; ws: string | null; update: ReturnType<typeof useUpdateIssue>; className: string }) {
  const labels = useLabels(ws);
  const create = useCreateLabel(ws);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const ids = i.labels.map((l) => l.id);
  const available = (labels.data?.data ?? []).filter((l) => !ids.includes(l.id));
  async function addNew(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    try {
      const l = await create.mutateAsync(name.trim());
      update.mutate({ labels: [...ids, l.id] });
      setName(""); setNaming(false);
    } catch { /* shown below */ }
  }
  return (
    <div className="flex flex-col gap-1">
      <span id={`labels-${i.id}`} className="text-[12px] font-semibold text-muted">Labels</span>
      {i.labels.length > 0 ? (
        <ul aria-labelledby={`labels-${i.id}`} className="m-0 flex list-none flex-wrap gap-1 p-0">
          {i.labels.map((l) => (
            <li key={l.id} className="flex items-center gap-1 rounded-full border border-line py-0.5 pl-2 pr-0.5 text-[11px]">
              <span className="inline-block h-2 w-2 rounded-full" style={{ background: l.color }} aria-hidden="true" />{l.name}
              <button type="button" aria-label={`Remove label ${l.name}`} onClick={() => update.mutate({ labels: ids.filter((x) => x !== l.id) })}
                className="grid h-4 w-4 place-items-center rounded-full text-muted hover:bg-surface-2 hover:text-fg">×</button>
            </li>
          ))}
        </ul>
      ) : <span className="text-[12px] font-normal text-muted">No labels</span>}
      {naming ? (
        <form onSubmit={addNew} className="flex gap-1.5">
          <label className="sr-only" htmlFor={`new-label-${i.id}`}>New label name</label>
          <input id={`new-label-${i.id}`} autoFocus value={name} maxLength={60} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setNaming(false); } }}
            placeholder="Label name" className="h-8 min-w-0 flex-1 rounded-lg border border-line bg-surface-2 px-2 text-[13px] text-fg" />
          <button type="submit" disabled={create.isPending || !name.trim()} className={`${btn.primary} ${btn.sm}`}>Create</button>
          <button type="button" onClick={() => setNaming(false)} className={`${btn.ghost} ${btn.sm}`}>Cancel</button>
        </form>
      ) : (
        <select aria-label="Add label" className={className} value="" onChange={(e) => {
          if (e.target.value === "__new") setNaming(true);
          else if (e.target.value) update.mutate({ labels: [...ids, e.target.value] });
        }}>
          <option value="">Add label…</option>
          {available.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          <option value="__new">+ New label…</option>
        </select>
      )}
      {create.isError && <p role="alert" className="m-0 text-[12px] text-danger">{errorMessage(create.error)}</p>}
    </div>
  );
}

const Composer = ({ ref, ws, issue, items, onTyping }: { ref: React.Ref<ComposerHandle>; ws: string | null; issue: Issue; items: readonly TimelineItem[]; onTyping?: () => void }) => {
  const [mode, setMode] = useState<"public" | "internal">("public");
  const [body, setBody] = useState("");
  const area = useRef<HTMLTextAreaElement>(null);
  const post = usePostMessage(ws, issue.key);
  const delivery = useDeliverableChannels(ws);
  // After a merge the issue has several customer conversations: say — and let the agent choose — where the reply goes.
  // The choice is fixed once they start writing, so a message arriving meanwhile cannot redirect it.
  const targets = useMemo(() => replyTargets(items), [items]);
  const [chosen, setChosen] = useState<string | null>(null);
  const target = targets.find((t) => t.id === chosen) ?? targets[0];
  const channel = target && isProviderChannel(target.channel) ? target.channel as Issue["channel"] : issue.channel;
  const session = useSession();
  const { current } = useCurrentWorkspace(session.data);
  const mySlack = useMySlack(ws, current?.role, channel === "slack");
  const slackName = channel === "slack" ? mySlack.data?.account?.name : undefined;
  const willDeliver = !isProviderChannel(channel) || !!delivery.data?.deliverable.includes(channel);
  useEffect(() => {
    const handle: ComposerHandle = { focus: (m) => { setMode(m); area.current?.focus(); } };
    if (typeof ref === "function") ref(handle);
    else if (ref) (ref as React.RefObject<ComposerHandle | null>).current = handle;
  }, [ref]);
  async function send(e?: FormEvent) {
    e?.preventDefault();
    if (!body.trim() || post.isPending) return;
    await post.mutateAsync({ body: body.trim(), visibility: mode, ...(mode === "public" && targets.length > 1 ? { conversation_id: target!.id } : {}) }).then(() => { setBody(""); setChosen(null); }).catch(() => undefined);
  }
  const onKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); }
    if (e.key === "Escape") area.current?.blur();
  };
  const internal = mode === "internal";
  return (
    <form onSubmit={send} aria-label="Composer" className={`flex flex-col gap-2 border-t border-line p-3 md:px-6 ${internal ? "bg-warn-soft" : "bg-surface"}`}>
      <div role="radiogroup" aria-label="Message type" className={`${segmented.bar} self-start`}>
        {(["public", "internal"] as const).map((m) => (
          <button key={m} type="button" role="radio" aria-checked={mode === m} onClick={() => setMode(m)}
            className={`${segmented.item} ${mode === m ? segmented.active : ""}`}>
            {m === "public" ? "Reply" : "Internal note"}
          </button>
        ))}
      </div>
      {!internal && targets.length > 1 && (
        <label className="flex min-w-0 items-center gap-2 text-[12px] text-muted">
          <span className="shrink-0">Reply to</span>
          <select aria-label="Reply to" value={target!.id} onChange={(e) => setChosen(e.target.value)} className="h-8 min-w-0 flex-1 rounded-lg border border-line bg-surface-2 px-2 text-[13px] text-fg">
            {targets.map((t) => <option key={t.id} value={t.id}>{`${t.name} · ${CHANNEL_LABEL[t.channel as Issue["channel"]] ?? t.channel} — ${t.text.replace(/\s+/g, " ").slice(0, 60)}`}</option>)}
          </select>
        </label>
      )}
      <label className="sr-only" htmlFor="composer-body">{internal ? "Internal note" : "Reply to the customer"}</label>
      <textarea id="composer-body" ref={area} value={body} onChange={(e) => { setBody(e.target.value); if (!chosen && target) setChosen(target.id); onTyping?.(); }} onKeyDown={onKey} rows={3}
        placeholder={internal ? "Only your team sees internal notes" : "Write a reply…"}
        className="w-full resize-y rounded-xl border border-line bg-surface-2 px-3 py-2 text-sm text-fg outline-none focus:border-accent" />
      {post.isError && <p role="alert" className="m-0 text-[13px] text-danger">{errorMessage(post.error)}</p>}
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] text-muted">{internal ? "Never sent to the customer." : !isProviderChannel(channel) ? "Visible to the customer through the API." : willDeliver ? (slackName ? `Sent to the customer's conversation as you (${slackName}).` : "Sent to the customer's conversation.") : `Saved on the issue but not sent: ${CHANNEL_LABEL[channel]} replies are not available yet.`} ⌘↵ to send</span>
        <button type="submit" disabled={!body.trim() || post.isPending} className={`${btn.primary} ${btn.md} shrink-0`}>
          {post.isPending ? "Sending…" : internal ? "Add note" : "Send"}
        </button>
      </div>
    </form>
  );
};
