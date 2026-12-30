import { useId, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { errorMessage } from "../lib/api.ts";
import { roleCan } from "../lib/accounts.ts";
import { relativeTime } from "../lib/issues.ts";
import { sourceState, useKnowledgeDocuments, useKnowledgeMutations, useKnowledgeSources, withScheme, type KnowledgeSource, type SourceState, type Visibility } from "../lib/knowledge.ts";
import { useCurrentWorkspace, useSession } from "../lib/session.ts";
import { Modal } from "../components/Modal.tsx";
import { btn, card, input } from "../components/ui.ts";

const STATE: Record<SourceState, { label: string; tone: string }> = {
  waiting: { label: "Waiting to start", tone: "border-line text-muted" },
  reading: { label: "Reading…", tone: "border-info text-info" },
  interrupted: { label: "Interrupted", tone: "border-warn text-warn" },
  ready: { label: "Up to date", tone: "border-success text-success" },
  failed: { label: "Could not be read", tone: "border-danger text-danger" },
};
const VISIBILITY: Record<Visibility, { label: string; help: string }> = {
  public: { label: "Customers and team", help: "Answers to customers may quote these pages." },
  internal: { label: "Team only", help: "Only your team is shown what these pages say. Never quoted to customers." },
};
const STOPPED: Record<NonNullable<NonNullable<KnowledgeSource["last_run"]>["stopped"]>, string> = {
  page_limit: "The website has more pages than Tickzy reads from one source. The rest was left out.",
  time_limit: "Reading took too long and was stopped. Some pages may be missing.",
  text_limit: "The website has more text than Tickzy reads from one source. The rest was left out.",
  site_unavailable: "The website stopped answering, so reading ended early. Some pages may be missing.",
};
const pages = (n: number) => `${n} page${n === 1 ? "" : "s"}`;
const ago = (iso: string) => { const t = relativeTime(iso); return t === "now" ? "just now" : /^\d+[mhd]$/.test(t) ? `${t} ago` : t; };

/** Knowledge (ux-spec S8, T-504b, FR-8.1): the websites Tickzy reads, whether that worked, and what was found. */
export function KnowledgePage() {
  const session = useSession();
  const { current } = useCurrentWorkspace(session.data);
  const ws = current?.workspace_id ?? null;
  const allowed = roleCan(current?.role, "knowledge:manage");
  const { source: open } = useSearch({ strict: false }) as { source?: string };
  const list = useKnowledgeSources(ws, allowed);
  const [adding, setAdding] = useState(false);
  const sources = list.data?.data ?? [];
  const full = !!list.data && sources.length >= list.data.limit;

  return (
    <section className="flex flex-col gap-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="m-0 text-2xl font-semibold tracking-tight">Knowledge</h1>
          <p className="m-0 mt-1 max-w-2xl text-sm text-muted">
            Websites Tickzy reads so that the AI can answer from your own documentation. AI answers that use them are still being built; you can prepare the sources now.
          </p>
        </div>
        {allowed && list.data && !full && <button type="button" className={`${btn.primary} ${btn.md}`} onClick={() => setAdding(true)}>Add website</button>}
      </div>
      {current && !allowed && <p className="m-0 text-sm text-muted">Only admins and agents can manage knowledge.</p>}
      {allowed && list.isPending && <p role="status" className="m-0 text-sm text-muted">Loading…</p>}
      {list.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(list.error)}</p>}
      {list.data && sources.length === 0 && (
        <div className={`${card} px-6 py-10 text-center`}>
          <h2 className="m-0 text-sm font-semibold">No websites yet</h2>
          <p className="mx-auto mb-0 mt-1 max-w-md text-[13px] text-muted">Add your public documentation or help center. Tickzy reads the page you give and everything below its address.</p>
        </div>
      )}
      {sources.length > 0 && (
        <>
          <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Websites">
            {sources.map((s) => <SourceCard key={s.id} ws={ws} source={s} open={open === s.id} />)}
          </ul>
          <p className="m-0 text-[13px] text-muted">{sources.length} of {list.data!.limit} websites.{full ? " Remove one to add another." : ""}</p>
        </>
      )}
      {adding && <SourceDialog ws={ws} source={null} onClose={() => setAdding(false)} />}
    </section>
  );
}

function SourceCard({ ws, source: s, open }: { ws: string | null; source: KnowledgeSource; open: boolean }) {
  const { remove, sync } = useKnowledgeMutations(ws);
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const id = useId();
  const state = sourceState(s);
  const error = remove.error ?? sync.error;
  const reading = state === "waiting" || state === "reading";
  // Names may repeat, so the buttons also say which website they are about.
  const which = <>{" "}<span className="sr-only">{s.name}</span></>;
  return (
    <li className={`${card} flex flex-col gap-3 p-4`} aria-labelledby={id}>
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-64 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={id} className="m-0 min-w-0 text-[15px] font-semibold [overflow-wrap:anywhere]">{s.name}</h2>
            <span role="status" className={`rounded-full border px-2 py-px text-[12px] font-semibold ${STATE[state].tone}`}>{STATE[state].label}</span>
          </div>
          <SiteLink url={s.url} className="text-[13px]" />
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={`${btn.secondary} ${btn.sm}`} disabled={!s.can_sync || sync.isPending} onClick={() => { remove.reset(); sync.mutate(s.id); }}>Read again{which}</button>
          <button type="button" className={`${btn.secondary} ${btn.sm}`} onClick={() => setEditing(true)}>Edit{which}</button>
          {!confirm && <button type="button" className={`${btn.danger} ${btn.sm}`} onClick={() => setConfirm(true)}>Remove{which}</button>}
        </div>
      </div>

      <dl className="m-0 flex flex-wrap gap-x-8 gap-y-2 text-[13px]">
        <div><dt className="text-muted">Pages</dt><dd className="m-0 font-semibold tabular-nums">{s.documents}{reading && !s.last_synced_at ? " so far" : ""}</dd></div>
        <div><dt className="text-muted">Last read</dt><dd className="m-0 font-semibold">{s.last_synced_at ? <time dateTime={s.last_synced_at} title={new Date(s.last_synced_at).toLocaleString()}>{ago(s.last_synced_at)}</time> : "Not yet"}</dd></div>
        <div><dt className="text-muted">Who may see it</dt><dd className="m-0 font-semibold">{VISIBILITY[s.visibility].label}</dd></div>
      </dl>

      {state === "failed" && (
        <p className="m-0 text-sm text-danger">
          {s.error?.message ?? "Something went wrong"}.{s.documents > 0 ? ` The ${pages(s.documents)} read before ${s.documents === 1 ? "is" : "are"} kept.` : ""}
        </p>
      )}
      {state === "interrupted" && <p className="m-0 text-sm">Reading stopped before it was finished. Read it again to continue.</p>}
      {state === "ready" && s.last_run && <Outcome run={s.last_run} />}

      {confirm && (
        <div role="group" aria-label={`Remove ${s.name}?`} className="flex flex-wrap items-center gap-2 rounded-xl bg-surface-2 p-3">
          <p className="m-0 min-w-0 flex-1 basis-56 text-[13px]">Remove this website{s.documents > 0 ? ` and the ${pages(s.documents)} read from it` : ""}? The website itself is not touched.</p>
          {/* The button that was pressed is gone: focus goes to the harmless choice. */}
          <button type="button" autoFocus className={`${btn.secondary} ${btn.sm}`} onClick={() => setConfirm(false)}>Keep it</button>
          <button type="button" className={`${btn.dangerSolid} ${btn.sm}`} disabled={remove.isPending}
            onClick={() => { sync.reset(); remove.mutate(s.id, { onSuccess: () => { if (open) void navigate({ to: "/knowledge", search: {}, replace: true }); }, onError: () => setConfirm(false) }); }}>
            Remove website
          </button>
        </div>
      )}
      {error && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(error)}</p>}

      {(s.documents > 0 || open) && (
        <Link to="/knowledge" search={open ? {} : { source: s.id }} replace className="self-start text-[13px] font-semibold text-accent-fg">
          {open ? "Hide pages" : "Show pages"}{which}
        </Link>
      )}
      {open && <Pages ws={ws} source={s} />}
      {editing && <SourceDialog ws={ws} source={s} onClose={() => setEditing(false)} />}
    </li>
  );
}

/** What the last complete run left out, and why. */
function Outcome({ run }: { run: NonNullable<KnowledgeSource["last_run"]> }) {
  // A page that was cut was read; the others were not.
  const skipped = run.problems.filter((p) => p.reason !== "cut");
  if (!run.stopped && !run.problems.length) return null;
  return (
    <div className="flex flex-col gap-2">
      {run.stopped && <p className="m-0 text-sm text-warn">{STOPPED[run.stopped]}</p>}
      {run.problems.length > 0 && (
        <details className="text-[13px]">
          <summary className="cursor-pointer font-semibold">
            {[run.pages_skipped > 0 && `${pages(run.pages_skipped)} not read`, run.problems.length > skipped.length && `${pages(run.problems.length - skipped.length)} read in part`].filter(Boolean).join(", ")}
          </summary>
          <ul className="m-0 mt-2 flex list-none flex-col gap-2 p-0" aria-label="Pages with problems">
            {run.problems.map((p, i) => (
              <li key={i} className="flex flex-col"><SiteLink url={p.url} /><span className="text-muted">{p.message}</span></li>
            ))}
          </ul>
          {run.pages_skipped > skipped.length && <p className="m-0 mt-2 text-muted">Only the first {skipped.length} are listed.</p>}
        </details>
      )}
    </div>
  );
}

function Pages({ ws, source }: { ws: string | null; source: KnowledgeSource }) {
  const q = useKnowledgeDocuments(ws, source);
  const rows = q.data?.pages.flatMap((p) => p.data) ?? [];
  return (
    <div className="flex flex-col gap-3 border-t border-line pt-3">
      {q.isPending && <p role="status" className="m-0 text-sm text-muted">Loading pages…</p>}
      {q.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(q.error)}</p>}
      {q.isSuccess && rows.length === 0 && <p className="m-0 text-sm text-muted">No pages have been read yet.</p>}
      {rows.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label={`Pages of ${source.name}`}>
          {rows.map((d) => (
            <li key={d.id} className="flex min-w-0 flex-col text-[13px]">
              <span className="text-sm font-medium [overflow-wrap:anywhere]">{d.title || "Untitled page"}</span>
              <SiteLink url={d.url} />
              <span className="text-muted">{d.characters.toLocaleString("en-US")} characters · text last changed {ago(d.changed_at)}</span>
            </li>
          ))}
        </ul>
      )}
      {q.hasNextPage && <button type="button" className={`${btn.secondary} ${btn.sm} self-start`} disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>Show more pages</button>}
    </div>
  );
}

/** Addresses come from other people's websites: only web addresses become links, and the site is not told where from. */
function SiteLink({ url, className = "" }: { url: string; className?: string }) {
  if (!/^https?:\/\//i.test(url)) return <span className={`text-muted [overflow-wrap:anywhere] ${className}`}>{url}</span>;
  return <a href={url} target="_blank" rel="noopener noreferrer" className={`self-start text-accent-fg [overflow-wrap:anywhere] ${className}`}>{url}{" "}<span className="sr-only">(opens in a new tab)</span></a>;
}

function SourceDialog({ ws, source, onClose }: { ws: string | null; source: KnowledgeSource | null; onClose: () => void }) {
  const { create, update } = useKnowledgeMutations(ws);
  const [url, setUrl] = useState("");
  const [name, setName] = useState(source?.name ?? "");
  const [visibility, setVisibility] = useState<Visibility>(source?.visibility ?? "public");
  const [missing, setMissing] = useState<string | null>(null);
  const action = source ? update : create;
  const id = useId();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const label = name.trim();
    const problem = source ? (label ? null : "Give the website a name.") : url.trim() ? null : "Enter the address of the website.";
    setMissing(problem);
    if (problem) return;
    if (source) update.mutate({ id: source.id, name: label, visibility }, { onSuccess: onClose });
    else create.mutate({ url: withScheme(url), ...(label ? { name: label } : {}), visibility }, { onSuccess: onClose });
  };
  const error = missing ?? (action.error ? errorMessage(action.error) : null);
  return (
    <Modal title={source ? `Edit ${source.name}` : "Add website"} titleId={`${id}-title`} onClose={onClose} onSubmit={submit}>
      {!source && (
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-url`} className="text-sm font-medium">Address</label>
          <input id={`${id}-url`} className={input} type="text" inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={url} maxLength={1000} placeholder="https://docs.example.com"
            aria-describedby={`${id}-url-help`} onChange={(e) => setUrl(e.target.value)} />
          <p id={`${id}-url-help`} className="m-0 text-[13px] text-muted">A public website. Tickzy reads this page and everything below its address, and follows the site's robots.txt.</p>
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${id}-name`} className="text-sm font-medium">Name{source ? "" : " (optional)"}</label>
        <input id={`${id}-name`} className={input} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
      </div>
      <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
        <legend className="mb-1 p-0 text-sm font-medium">Who may see what it says</legend>
        {(["public", "internal"] as const).map((v) => (
          <label key={v} className="flex items-start gap-2 text-sm">
            <input type="radio" name={`${id}-visibility`} className="mt-1" checked={visibility === v} onChange={() => setVisibility(v)} />
            <span className="flex flex-col"><span className="font-medium">{VISIBILITY[v].label}</span><span className="text-[13px] text-muted">{VISIBILITY[v].help}</span></span>
          </label>
        ))}
      </fieldset>
      {error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={`${btn.ghost} ${btn.md}`} onClick={onClose}>Cancel</button>
        <button type="submit" className={`${btn.primary} ${btn.md}`} disabled={action.isPending}>{source ? "Save" : "Add website"}</button>
      </div>
    </Modal>
  );
}
