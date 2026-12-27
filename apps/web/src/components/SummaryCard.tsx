import { useId, useState } from "react";
import { errorMessage } from "../lib/api.ts";
import { relativeTime, useIssueSummary, useSummarise } from "../lib/issues.ts";
import { SparkIcon } from "./icons.tsx";
import { btn } from "./ui.ts";

/** Below this many messages, reading them is as quick as asking. */
const WORTH_IT = 3;

/** "Catch up" (T-503a, FR-7.2): the AI summary above the timeline. Nothing is shown where AI summaries are off. */
export function SummaryCard({ ws, issueRef, messages, canAsk }: { ws: string | null; issueRef: string; messages: number; canAsk: boolean }) {
  const { data } = useIssueSummary(ws, issueRef);
  const ask = useSummarise(ws, issueRef);
  const [open, setOpen] = useState(true);
  const bodyId = useId();
  if (!data?.available) return null;
  const s = data.summary;
  if (!s && (!canAsk || messages < WORTH_IT)) return null;
  const askButton = (label: string) => (
    <button type="button" onClick={() => { setOpen(true); ask.mutate(); }} disabled={ask.isPending} className={`${btn.secondary} ${btn.sm} shrink-0`}>{ask.isPending ? "Summarizing…" : label}</button>
  );
  return (
    <section aria-label="AI summary" className="border-b border-line bg-accent-soft px-4 py-2.5 text-sm md:px-6">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <span className="flex shrink-0 text-accent-fg"><SparkIcon size={16} /></span>
        <h3 className="m-0 text-[13px] font-semibold text-accent-fg">{s ? "Summary" : "New to this conversation?"}</h3>
        {s && <span className="text-[12px] text-fg/80">{s.up_to_date ? relativeTime(s.created_at) : `${relativeTime(s.created_at)} · the conversation has changed since`}</span>}
        <span className="ml-auto flex items-center gap-1.5">
          {!s && askButton("Summarize")}
          {s && !s.up_to_date && canAsk && askButton("Update")}
          {s && <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)} className="h-8 rounded-[10px] px-2 text-[13px] font-medium text-accent-fg hover:underline">{open ? "Hide" : "Show"}</button>}
        </span>
      </div>
      {ask.isError && <p role="alert" className="m-0 mt-1.5 text-[13px] text-danger">{errorMessage(ask.error)}</p>}
      {/* Announced when it arrives; a long one scrolls so the conversation stays in view. */}
      <div id={bodyId} role="status">
        {s && open && (
          <div tabIndex={0} role="group" aria-label="Summary text" className="mt-1.5 flex max-h-[32vh] flex-col gap-2 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-primary">
            <p className="m-0 leading-relaxed">{s.text}</p>
            {s.open_points.length > 0 && (
              <div>
                <h4 className="m-0 text-[13px] font-semibold">Still open</h4>
                <ul className="m-0 mt-0.5 list-disc pl-5 leading-relaxed">{s.open_points.map((p, i) => <li key={i}>{p}</li>)}</ul>
              </div>
            )}
            <p className="m-0 text-[12px] text-fg/80">
              Written by AI from {s.messages_read < s.messages_total ? `${s.messages_read} of ${s.messages_total} messages (the first and the latest)` : `${s.messages_read} message${s.messages_read === 1 ? "" : "s"}`}
              {s.includes_notes ? ", including internal notes" : ""}. Only your team sees it. Check before you rely on it.
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
