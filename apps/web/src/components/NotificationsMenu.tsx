import { useEffect, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { BellIcon } from "./icons.tsx";
import { notificationHeadline, useMarkRead, useNotifications, type AppNotification } from "../lib/notifications.ts";
import { relativeTime } from "../lib/issues.ts";

/**
 * Top-bar bell (T-402b-2, FR-5.4, UX S2): your notifications with an unread count. Opening one marks it read and
 * opens the issue; "Mark all read" clears the count. A disclosure (button + panel of links), not an ARIA menu.
 */
export function NotificationsMenu({ workspaceId, className }: { workspaceId: string | null; className: string }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const navigate = useNavigate();
  const q = useNotifications(workspaceId);
  const markRead = useMarkRead(workspaceId);
  const unread = q.data?.unread_count ?? 0;
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); button.current?.focus(); } };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  const openOne = (n: AppNotification) => {
    if (!n.read_at) markRead.mutate({ ids: [n.id] });
    setOpen(false);
    void navigate({ to: "/inbox", search: { issue: n.issue.key } as never });
  };
  const label = unread ? `Notifications, ${unread} unread` : "Notifications";

  return (
    <div ref={root} className="relative">
      <button ref={button} type="button" aria-expanded={open} aria-controls="notifications-panel" onClick={() => setOpen((o) => !o)} aria-label={label} title="Notifications" className={`${className} relative`}>
        <BellIcon size={18} />
        {unread > 0 && (
          <span aria-hidden="true" className="absolute -right-1.5 -top-1.5 min-w-[18px] rounded-full bg-danger px-1 text-center text-[11px] font-semibold leading-[18px] text-danger-fg tabular-nums">
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>
      {open && (
        <section id="notifications-panel" aria-label="Notifications"
          className="fixed inset-x-4 top-[72px] z-30 flex max-h-[min(520px,calc(100dvh-160px))] flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-lg sm:absolute sm:inset-x-auto sm:right-0 sm:top-[calc(100%+8px)] sm:w-[380px]">
          <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-3">
            <h2 className="text-[15px] font-semibold">Notifications</h2>
            <button type="button" disabled={!unread || markRead.isPending} onClick={() => markRead.mutate({ all: true })}
              className="rounded-lg px-2 py-1 text-[13px] font-medium text-fg hover:bg-surface-2 disabled:text-muted disabled:hover:bg-transparent">Mark all read</button>
          </div>
          {q.isError ? (
            <p role="alert" className="px-4 py-6 text-[14px] text-muted">Notifications could not be loaded. Try again in a moment.</p>
          ) : !q.data ? (
            <p className="px-4 py-6 text-[14px] text-muted">Loading…</p>
          ) : q.data.data.length === 0 ? (
            <p className="px-4 py-6 text-[14px] text-muted">No notifications yet. Issues assigned to you and SLA warnings and breaches on your issues appear here.</p>
          ) : (
            <ul className="min-h-0 flex-1 overflow-y-auto py-1">
              {q.data.data.map((n) => (
                <li key={n.id}>
                  <button type="button" onClick={() => openOne(n)} className="flex w-full items-start gap-3 px-4 py-2.5 text-left hover:bg-surface-2">
                    <span aria-hidden="true" className={`mt-[7px] h-2 w-2 shrink-0 rounded-full ${n.read_at ? "bg-transparent" : "bg-danger"}`} />
                    <span className="min-w-0 flex-1">
                      <span className={`block text-[13px] font-semibold ${n.type === "sla.breached" ? "text-danger" : n.type === "sla.warning" ? "text-warn" : "text-accent-fg"}`}>{notificationHeadline(n)}</span>
                      <span className="block truncate text-[14px] text-fg">{n.issue.key} · {n.issue.title}</span>
                      <span className="block text-[12px] text-muted">{relativeTime(n.created_at)}{n.read_at ? "" : " · unread"}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
