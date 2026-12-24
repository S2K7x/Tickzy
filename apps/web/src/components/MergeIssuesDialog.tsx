import { useState, type FormEvent } from "react";
import { isOpen } from "@tickzy/shared/lifecycle";
import { Modal } from "./Modal.tsx";
import { ChannelBadge, StatusChip } from "./issue-ui.tsx";
import { btn } from "./ui.ts";
import { relativeTime, useMergeIssues, type Issue } from "../lib/issues.ts";
import { errorMessage } from "../lib/api.ts";

/** Why `gone` cannot be merged into `kept` (the server's rules, ADR-055); null = it can. */
export function mergeProblem(kept: Issue, gone: Issue): string | null {
  if (kept.account && gone.account && kept.account.id !== gone.account.id) return `These issues belong to different accounts (${kept.account.name} and ${gone.account.name}) and cannot be merged.`;
  if (!isOpen(kept.status.category)) return `${kept.key} is ${kept.status.name.toLowerCase()}. Only an open issue can be kept.`;
  if (!isOpen(gone.status.category) && gone.status.category !== "resolved") return `${gone.key} is ${gone.status.name.toLowerCase()} and cannot be merged.`;
  return null;
}

/** Merge two issues (UX W6, ADR-055): choose the one to keep; the other's conversations continue there. */
export function MergeIssuesDialog({ ws, issues, onClose, onMerged }: { ws: string | null; issues: readonly [Issue, Issue]; onClose: () => void; onMerged: (kept: Issue) => void }) {
  const merge = useMergeIssues(ws);
  const [first, second] = [...issues].sort((a, b) => a.created_at.localeCompare(b.created_at)) as [Issue, Issue];
  // The older one, unless only the newer one can be kept.
  const [keepId, setKeepId] = useState(mergeProblem(first, second) && !mergeProblem(second, first) ? second.id : first.id);
  const [kept, gone] = keepId === first.id ? [first, second] : [second, first];
  const problem = mergeProblem(kept, gone);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (problem || merge.isPending) return;
    const done = await merge.mutateAsync({ kept: kept.key, issue: gone.key }).catch(() => null);
    if (done) onMerged(done.issue);
  }

  return (
    <Modal title="Merge issues" titleId="merge-title" size="lg" onClose={onClose} onSubmit={submit}>
      <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
        <legend className="mb-1.5 p-0 text-sm font-medium">Which issue do you want to keep?</legend>
        {[first, second].map((i) => (
          <label key={i.id} className="flex min-w-0 cursor-pointer items-start gap-3 rounded-xl border border-line p-3 hover:bg-surface-2/60 has-[:checked]:border-primary">
            <input type="radio" name="keep" checked={i.id === keepId} onChange={() => { setKeepId(i.id); merge.reset(); }} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--primary)]" />
            <span className="flex min-w-0 flex-col gap-1">
              <span className="text-[12px] text-muted"><span className="font-semibold text-fg">{i.key}</span> · {i.account?.name ?? "No account"}{i.requester?.name ? ` · ${i.requester.name}` : ""} · {relativeTime(i.created_at)}</span>
              <span className="line-clamp-2 text-sm [overflow-wrap:anywhere]">{i.title}</span>
              <span className="flex items-center gap-1.5"><StatusChip status={i.status} /><ChannelBadge channel={i.channel} /></span>
            </span>
          </label>
        ))}
      </fieldset>
      {problem ? <p role="alert" className="m-0 text-sm text-danger">{problem}</p> : (
        <p className="m-0 text-sm text-muted">The messages and notes of {gone.key} move to {kept.key}, and later replies from its customer arrive there. {gone.key} is closed. {kept.key} keeps its own title, priority, assignee and labels. This cannot be undone.</p>
      )}
      {merge.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(merge.error)}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} className={`${btn.secondary} ${btn.md}`}>Cancel</button>
        <button type="submit" disabled={!!problem || merge.isPending} className={`${btn.primary} ${btn.md}`}>{merge.isPending ? "Merging…" : `Merge into ${kept.key}`}</button>
      </div>
    </Modal>
  );
}
