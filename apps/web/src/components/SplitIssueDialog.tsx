import { useState, type FormEvent } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Modal } from "./Modal.tsx";
import { btn, input } from "./ui.ts";
import { relativeTime, useIssueThreads, useSplitIssue, type Issue, type IssueThread } from "../lib/issues.ts";
import { errorMessage } from "../lib/api.ts";

const STAYS: Record<NonNullable<IssueThread["stays"]>, (key: string) => string> = {
  first: (key) => `Stays in ${key}: replies are posted in this thread.`,
  started_elsewhere: (key) => `Stays in ${key}: this thread started on an earlier issue.`,
  deleted: (key) => `Stays in ${key}: its first message was deleted in Slack.`,
};

/** Split an issue (UX W6, ADR-054): choose the Slack threads that are a different request; they become a new issue. */
export function SplitIssueDialog({ ws, issue, onClose }: { ws: string | null; issue: Issue; onClose: () => void }) {
  const threads = useIssueThreads(ws, issue.key);
  const split = useSplitIssue(ws, issue.key);
  const navigate = useNavigate();
  const [chosen, setChosen] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const list = threads.data?.data ?? [];
  // A thread can leave while the dialog is open (someone else split it): only count what is still offered.
  const picked = list.filter((t) => t.stays === null && chosen.includes(t.message_id));
  const messages = picked.reduce((n, t) => n + t.messages, 0);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!picked.length || split.isPending) return;
    const done = await split.mutateAsync({ threads: picked.map((t) => t.message_id), ...(title.trim() ? { title: title.trim() } : {}) }).catch(() => null);
    if (!done) return;
    onClose();
    await navigate({ to: "/inbox", search: ((prev: Record<string, unknown>) => ({ ...prev, issue: done.issue.key })) as never });
  }

  return (
    <Modal title={`Split ${issue.key}`} titleId="split-title" size="lg" onClose={onClose} onSubmit={submit}>
      <p className="m-0 text-sm text-muted">Choose the Slack threads that are about something else. They move to a new issue with their replies; internal notes stay here.</p>
      {threads.isPending && <p role="status" className="m-0 text-sm text-muted">Loading threads…</p>}
      {threads.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(threads.error)}</p>}
      {list.length > 0 && (
        <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
          <legend className="mb-1.5 p-0 text-sm font-medium">Slack threads</legend>
          {list.map((t) => (
            <label key={t.message_id} className={`flex min-w-0 items-start gap-3 rounded-xl border border-line p-3 ${t.stays ? "bg-surface-2" : "cursor-pointer hover:bg-surface-2/60"}`}>
              <input type="checkbox" disabled={t.stays !== null} checked={picked.includes(t)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--primary)]"
                onChange={() => setChosen((c) => (c.includes(t.message_id) ? c.filter((x) => x !== t.message_id) : [...c, t.message_id]))} />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-[12px] text-muted"><span className="font-semibold text-fg">{t.author || "Customer"}</span> · {relativeTime(t.created_at)} · {t.messages} message{t.messages === 1 ? "" : "s"}</span>
                <span className="line-clamp-2 text-sm [overflow-wrap:anywhere]">{t.text || "(no text)"}</span>
                {t.stays && <span className="text-[12px] text-muted">{STAYS[t.stays](issue.key)}</span>}
              </span>
            </label>
          ))}
        </fieldset>
      )}
      <div className="flex flex-col gap-1.5">
        <label htmlFor="split-name" className="text-sm font-medium">Title of the new issue <span className="font-normal text-muted">(optional)</span></label>
        <input id="split-name" value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} placeholder="Taken from its first message" className={input} />
      </div>
      {split.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(split.error)}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} className={`${btn.secondary} ${btn.md}`}>Cancel</button>
        <button type="submit" disabled={!picked.length || split.isPending} className={`${btn.primary} ${btn.md}`}>
          {split.isPending ? "Splitting…" : picked.length ? `Move ${messages} message${messages === 1 ? "" : "s"} to a new issue` : "Move to a new issue"}
        </button>
      </div>
    </Modal>
  );
}
