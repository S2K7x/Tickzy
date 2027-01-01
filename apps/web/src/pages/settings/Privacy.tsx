import { useDeferredValue, useId, useState, type FormEvent } from "react";
import { errorMessage } from "../../lib/api.ts";
import type { Contact } from "../../lib/accounts.ts";
import { useCurrentWorkspace, useSession } from "../../lib/session.ts";
import { longDate, saveFile, usePeopleSearch, usePrivacyMutations, useWorkspaceDetails, workspaceExportUrl, type ErasureResult } from "../../lib/privacy.ts";
import { Modal } from "../../components/Modal.tsx";
import { btn, card, input } from "../../components/ui.ts";

const emailsOf = (c: Contact) => c.identities.filter((i) => i.kind === "email").map((i) => i.external_key);
const label = (c: Contact) => c.name || emailsOf(c)[0] || "Unnamed contact";

/** Settings › Data & privacy (T-608, NFR-4, ADR-064): a person's request, the workspace's data, and leaving Tickzy. */
export function PrivacyPage() {
  const session = useSession();
  const { current } = useCurrentWorkspace(session.data);
  const ws = current?.workspace_id ?? null;
  if (current && current.role !== "admin") {
    return (
      <div className="flex flex-col gap-2">
        <h2 className="m-0 text-lg font-semibold">Data & privacy</h2>
        <p className="m-0 text-sm text-muted">Only admins can export or erase data.</p>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-lg font-semibold">Data & privacy</h2>
        <p className="m-0 text-sm text-muted">Answer a customer's request about their personal data, take your data with you, or delete the workspace. Everything done here is in the audit log.</p>
      </div>
      <People ws={ws} />
      <Export ws={ws} />
      <DeleteWorkspace ws={ws} />
    </div>
  );
}

function People({ ws }: { ws: string | null }) {
  const [text, setText] = useState("");
  const q = useDeferredValue(text.trim());
  const people = usePeopleSearch(ws, q);
  const { exportPerson } = usePrivacyMutations(ws);
  const [erasing, setErasing] = useState<Contact | null>(null);
  const [erased, setErased] = useState<ErasureResult | null>(null);
  const id = useId();
  const download = async (c: Contact) => {
    const data = await exportPerson.mutateAsync(c.id).catch(() => null);
    if (data) saveFile(`tickzy-person-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data, null, 2), "application/json");
  };
  const found = people.data?.data ?? [];
  return (
    <section aria-labelledby={`${id}-h`} className={`${card} flex flex-col gap-3 p-5`}>
      <h3 id={`${id}-h`} className="m-0 text-[15px] font-semibold">A customer's personal data</h3>
      <p className="m-0 text-sm text-muted">When someone asks what you hold about them, export it and send them the file. When they ask to be forgotten, erase them.</p>
      <label htmlFor={id} className="text-sm font-medium">Find the person by name or email</label>
      <input id={id} type="search" value={text} maxLength={100} autoComplete="off" placeholder="name@company.com" onChange={(e) => { setText(e.target.value); setErased(null); }} className={`${input} max-w-md`} />
      <div aria-live="polite" className="flex flex-col gap-2 empty:hidden">
        {erased && <p role="status" className="m-0 text-sm text-success">Erased: {erased.messages} message{erased.messages === 1 ? "" : "s"}, {erased.files} file{erased.files === 1 ? "" : "s"}, {erased.identities} identit{erased.identities === 1 ? "y" : "ies"}.</p>}
        {exportPerson.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(exportPerson.error)}</p>}
        {people.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(people.error)}</p>}
        {q.length >= 2 && people.isSuccess && found.length === 0 && <p className="m-0 text-sm text-muted">Nobody matches “{q}”.</p>}
      </div>
      {q.length >= 2 && found.length > 0 && (
        <ul aria-label="People found" className="m-0 flex list-none flex-col p-0">
          {found.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-2 border-t border-line py-2.5">
              <span className="flex min-w-0 flex-1 basis-48 flex-col">
                <span className="truncate text-sm font-semibold">{label(c)}</span>
                <span className="text-[12px] text-muted [overflow-wrap:anywhere]">{c.identities.map((i) => (i.kind === "email" ? i.external_key : `${i.kind}: ${i.external_key}`)).join(" · ") || "No identities"}</span>
              </span>
              <button type="button" className={`${btn.secondary} ${btn.sm}`} disabled={exportPerson.isPending} aria-label={`Export the data of ${label(c)}`} onClick={() => void download(c)}>{exportPerson.isPending && exportPerson.variables === c.id ? "Exporting…" : "Export"}</button>
              <button type="button" className={`${btn.danger} ${btn.sm}`} aria-label={`Erase ${label(c)}`} onClick={() => setErasing(c)}>Erase…</button>
            </li>
          ))}
        </ul>
      )}
      {people.data?.next_cursor && q.length >= 2 && <p className="m-0 text-[13px] text-muted">More people match. Type more of the name or the full email.</p>}
      {erasing && <ErasePerson ws={ws} person={erasing} onClose={() => setErasing(null)} onDone={(r) => { setErasing(null); setErased(r); }} />}
    </section>
  );
}

function ErasePerson({ ws, person, onClose, onDone }: { ws: string | null; person: Contact; onClose: () => void; onDone: (r: ErasureResult) => void }) {
  const { erasePerson } = usePrivacyMutations(ws);
  const [sure, setSure] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!sure) return;
    const r = await erasePerson.mutateAsync(person.id).catch(() => null);
    if (r) onDone(r);
  };
  return (
    <Modal title={`Erase ${label(person)}?`} titleId="erase-person-title" onClose={onClose} onSubmit={(e) => void submit(e)}>
      <ul className="m-0 flex list-disc flex-col gap-1.5 pl-5 text-sm text-muted">
        <li>Their name, addresses and chat sessions are removed.</li>
        <li>Conversations with them alone lose all their text and files, your team's replies and notes included.</li>
        <li>In conversations with other customers, only what they wrote goes. Check those for mentions of them.</li>
        <li>The issues stay, without a title, so your reports don't change.</li>
      </ul>
      <label className="flex items-start gap-2.5 text-sm"><input type="checkbox" className="mt-0.5 h-4 w-4 accent-[var(--accent)]" checked={sure} onChange={(e) => setSure(e.target.checked)} />I understand that this cannot be undone</label>
      {erasePerson.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(erasePerson.error)}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} className={`${btn.secondary} ${btn.md}`}>Cancel</button>
        <button type="submit" disabled={!sure || erasePerson.isPending} className={`${btn.dangerSolid} ${btn.md}`}>{erasePerson.isPending ? "Erasing…" : "Erase for good"}</button>
      </div>
    </Modal>
  );
}

function Export({ ws }: { ws: string | null }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={`${card} flex flex-col gap-3 p-5`}>
      <h3 id={id} className="m-0 text-[15px] font-semibold">Export the workspace</h3>
      <p className="m-0 text-sm text-muted">One ZIP with your accounts, contacts, issues, messages, internal notes, settings and files, as JSON and CSV. It contains personal data: store it safely.</p>
      {ws && <a href={workspaceExportUrl(ws)} download className={`${btn.secondary} ${btn.md} self-start no-underline`}>Download the export</a>}
      <p className="m-0 text-[13px] text-muted">The file is built while it downloads, so your browser can't show how long it will take.</p>
    </section>
  );
}

function DeleteWorkspace({ ws }: { ws: string | null }) {
  const details = useWorkspaceDetails(ws);
  const { cancelDeletion } = usePrivacyMutations(ws);
  const [asking, setAsking] = useState(false);
  const id = useId();
  const w = details.data;
  return (
    <section aria-labelledby={id} className={`${card} flex flex-col gap-3 p-5`}>
      <h3 id={id} className="m-0 text-[15px] font-semibold">Delete the workspace</h3>
      {details.isPending && <p role="status" className="m-0 text-sm text-muted">Loading…</p>}
      {details.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(details.error)}</p>}
      {w && !w.delete_after && (
        <>
          <p className="m-0 text-sm text-muted">Everything is deleted for good 14 days after you ask. Until then the workspace keeps working, and any admin can cancel. All admins are told by email.</p>
          <button type="button" className={`${btn.danger} ${btn.md} self-start !px-4 border border-line`} onClick={() => setAsking(true)}>Delete workspace…</button>
        </>
      )}
      {w?.delete_after && (
        <>
          <p className="m-0 text-sm">This workspace will be deleted on <strong>{longDate(w.delete_after)}</strong>. Export your data before then if you need it.</p>
          <button type="button" className={`${btn.primary} ${btn.md} self-start`} disabled={cancelDeletion.isPending} onClick={() => cancelDeletion.mutate()}>{cancelDeletion.isPending ? "Cancelling…" : "Keep the workspace"}</button>
        </>
      )}
      <div aria-live="polite" className="empty:hidden">{cancelDeletion.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(cancelDeletion.error)}</p>}</div>
      {asking && w && <ConfirmDelete ws={ws} name={w.name} onClose={() => setAsking(false)} />}
    </section>
  );
}

function ConfirmDelete({ ws, name, onClose }: { ws: string | null; name: string; onClose: () => void }) {
  const { requestDeletion } = usePrivacyMutations(ws);
  const [typed, setTyped] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await requestDeletion.mutateAsync(typed).then(() => true).catch(() => false)) onClose();
  };
  return (
    <Modal title={`Delete ${name}?`} titleId="delete-workspace-title" onClose={onClose} onSubmit={(e) => void submit(e)}>
      <p className="m-0 text-sm text-muted">In 14 days all issues, messages, customers, files and settings are deleted, Slack is disconnected, and members who use no other workspace lose their account.</p>
      <label className="flex flex-col gap-1.5 text-sm font-medium">Type the workspace's name, {name}, to confirm
        <input value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={200} autoComplete="off" className={input} />
      </label>
      {requestDeletion.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(requestDeletion.error)}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} className={`${btn.secondary} ${btn.md}`}>Cancel</button>
        <button type="submit" disabled={typed.trim() !== name.trim() || requestDeletion.isPending} className={`${btn.dangerSolid} ${btn.md}`}>{requestDeletion.isPending ? "Saving…" : "Delete in 14 days"}</button>
      </div>
    </Modal>
  );
}
