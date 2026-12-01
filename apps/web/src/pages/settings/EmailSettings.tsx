import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, errorMessage } from "../../lib/api.ts";
import { useCurrentWorkspace, useSession } from "../../lib/session.ts";
import { inputClass } from "../AuthLayout.tsx";

const card = "rounded-2xl border border-line bg-surface";
const smallButton = "inline-flex h-9 items-center justify-center rounded-[10px] border border-line bg-surface px-3 text-[13px] font-semibold text-fg hover:bg-surface-2 disabled:opacity-60";
const primaryButton = "inline-flex h-11 items-center justify-center rounded-[10px] bg-primary px-4 text-sm font-semibold text-primary-fg disabled:opacity-60";

interface ForwardingAddress { id: string; address: string; name: string; status: "active" | "disabled"; created_at: string }
interface DnsRecord { type: "TXT" | "CNAME"; host: string; value: string; purpose: "dkim" | "return_path"; verified: boolean }
interface SendingDomain {
  id: string; domain: string; from_address: string; status: "pending" | "verified"; dns_records: DnsRecord[];
  last_checked_at: string | null; verified_at: string | null;
}

/** Settings › Email (ux-spec S10 "Email": addresses, forwarding instructions, DNS records with verification). Admins only. */
export function EmailSettings() {
  const session = useSession();
  const { current } = useCurrentWorkspace(session.data);
  const wsId = current?.workspace_id ?? null;
  if (current && current.role !== "admin") {
    return (
      <div className="flex flex-col gap-2">
        <h2 className="m-0 text-lg font-semibold">Email</h2>
        <p className="m-0 text-sm text-muted">Only admins can manage email addresses and sending domains.</p>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-lg font-semibold">Email</h2>
        <p className="m-0 text-sm text-muted">Receive customer email by forwarding your support address to Tickzy, and send replies from your own domain.</p>
      </div>
      {wsId && <ForwardingAddresses wsId={wsId} />}
      {wsId && <SendingDomainSection wsId={wsId} />}
    </div>
  );
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button type="button" className={smallButton} aria-label={`Copy ${label}`}
      onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true), () => setCopied(false))}>
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

function ForwardingAddresses({ wsId }: { wsId: string }) {
  const qc = useQueryClient();
  const key = ["email-addresses", wsId];
  const list = useQuery({ queryKey: key, queryFn: () => api<{ inbound_domain: string | null; data: ForwardingAddress[] }>("/v1/channels/email/addresses", { workspaceId: wsId }) });
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function create(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await api("/v1/channels/email/addresses", { method: "POST", workspaceId: wsId, body: { name: name.trim() || "Support" } });
      setName("");
      await qc.invalidateQueries({ queryKey: key });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="fwd-heading" className={card}>
      <div className="flex flex-col gap-1 border-b border-line px-5 py-3">
        <h3 id="fwd-heading" className="m-0 text-[15px] font-semibold">Forwarding addresses</h3>
        <p className="m-0 text-[13px] text-muted">In your email provider, forward your support address (for example support@yourcompany.com) to one of these. Each email becomes an issue.</p>
      </div>
      {list.isPending && <p role="status" className="m-0 px-5 py-4 text-sm text-muted">Loading…</p>}
      {list.isError && <p role="alert" className="m-0 px-5 py-4 text-sm text-danger">{errorMessage(list.error)}</p>}
      {list.data && !list.data.inbound_domain && (
        <p className="m-0 px-5 py-4 text-sm text-muted">Receiving email is not set up on this server yet, so forwarding addresses cannot be created.</p>
      )}
      {list.data?.inbound_domain && (
        <>
          {list.data.data.length === 0 && <p className="m-0 px-5 py-4 text-sm text-muted">No forwarding address yet.</p>}
          <ul className="m-0 list-none p-0">
            {list.data.data.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-3 border-b border-line px-5 py-3">
                <div className="flex min-w-0 flex-1 basis-56 flex-col gap-0.5">
                  <span className="text-sm font-semibold">{a.name}{a.status === "disabled" && <span className="ml-2 text-[12px] font-normal text-muted">Disabled</span>}</span>
                  <span className="font-mono text-[13px] [overflow-wrap:anywhere]">{a.address}</span>
                </div>
                <CopyButton value={a.address} label={`address ${a.address}`} />
              </li>
            ))}
          </ul>
          <form onSubmit={create} noValidate className="flex flex-col gap-2 px-5 py-4 sm:flex-row sm:items-end">
            <div className="flex flex-1 flex-col gap-1.5">
              <label htmlFor="fwd-name" className="text-sm font-medium">Label</label>
              <input id="fwd-name" className={inputClass} value={name} maxLength={200} placeholder="Support" onChange={(e) => setName(e.target.value)} />
            </div>
            <button type="submit" className={`${smallButton} h-11`} disabled={busy}>Create address</button>
          </form>
          {error && <p role="alert" className="m-0 px-5 pb-4 text-sm text-danger">{error}</p>}
        </>
      )}
    </section>
  );
}

function SendingDomainSection({ wsId }: { wsId: string }) {
  const qc = useQueryClient();
  const key = ["sending-domain", wsId];
  const q = useQuery({ queryKey: key, queryFn: () => api<{ configured: boolean; domain: SendingDomain | null }>("/v1/channels/email/sending-domain", { workspaceId: wsId }) });
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const run = async (fn: () => Promise<unknown>, done?: (r: unknown) => string | null) => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const r = await fn();
      await qc.invalidateQueries({ queryKey: key });
      setNotice(done?.(r) ?? null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const d = q.data?.domain ?? null;

  return (
    <section aria-labelledby="sd-heading" className={card}>
      <div className="flex flex-col gap-1 border-b border-line px-5 py-3">
        <h3 id="sd-heading" className="m-0 text-[15px] font-semibold">Sending domain</h3>
        <p className="m-0 text-[13px] text-muted">Replies come from your own domain once its DNS records are verified. Until then they come from Tickzy's address.</p>
      </div>
      <div className="flex flex-col gap-4 px-5 py-4">
        {q.isPending && <p role="status" className="m-0 text-sm text-muted">Loading…</p>}
        {q.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(q.error)}</p>}
        {q.data && !q.data.configured && !d && <p className="m-0 text-sm text-muted">Custom sending domains are not available on this server yet. Replies are sent from Tickzy's address.</p>}
        {q.data?.configured && !d && <AddDomainForm busy={busy} onSubmit={(domain, local) => run(() => api("/v1/channels/email/sending-domain", { method: "POST", workspaceId: wsId, body: { domain, from_local_part: local } }))} />}
        {d && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold">{d.domain}</span>
              {d.status === "verified"
                ? <span className="rounded-full border border-success px-2 py-px text-[12px] font-semibold text-success">Verified</span>
                : <span className="rounded-full border border-warn px-2 py-px text-[12px] font-semibold text-warn">Waiting for DNS</span>}
            </div>
            <p className="m-0 text-sm">
              {d.status === "verified" ? <>Replies are sent from <strong>{d.from_address}</strong>.</> : <>Once verified, replies will be sent from <strong>{d.from_address}</strong>. Add these records at your DNS provider, then check them.</>}
            </p>
            <DnsRecords records={d.dns_records} />
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className={smallButton} disabled={busy}
                onClick={() => void run(() => api<SendingDomain>("/v1/channels/email/sending-domain/verify", { method: "POST", workspaceId: wsId }),
                  (r) => ((r as SendingDomain).status === "verified" ? "Verified: replies now come from your domain." : "Not verified yet. DNS changes can take up to 48 hours to appear."))}>
                Check DNS records
              </button>
              {d.last_checked_at && <span className="text-[13px] text-muted">Last checked {new Date(d.last_checked_at).toLocaleString()}</span>}
              <span className="flex-1" />
              {confirmRemove ? (
                <>
                  <button type="button" className={`${smallButton} !border-danger !text-danger`} disabled={busy}
                    onClick={() => { setConfirmRemove(false); void run(() => api("/v1/channels/email/sending-domain", { method: "DELETE", workspaceId: wsId }), () => "Removed. Replies are sent from Tickzy's address again."); }}>
                    Confirm remove
                  </button>
                  <button type="button" className={smallButton} onClick={() => setConfirmRemove(false)}>Cancel</button>
                </>
              ) : (
                <button type="button" className={smallButton} onClick={() => setConfirmRemove(true)}>Remove domain</button>
              )}
            </div>
          </>
        )}
        <div aria-live="polite" className="empty:hidden">
          {notice && <p role="status" className="m-0 text-sm text-success">{notice}</p>}
          {error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}
        </div>
      </div>
    </section>
  );
}

function AddDomainForm({ busy, onSubmit }: { busy: boolean; onSubmit: (domain: string, local: string) => void }) {
  const [domain, setDomain] = useState("");
  const [local, setLocal] = useState("support");
  return (
    <form noValidate className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); onSubmit(domain.trim(), local.trim()); }}>
      <div className="flex flex-col gap-3 sm:flex-row">
        <div className="flex flex-col gap-1.5 sm:w-40">
          <label htmlFor="sd-local" className="text-sm font-medium">Send as</label>
          <input id="sd-local" className={inputClass} value={local} maxLength={64} onChange={(e) => setLocal(e.target.value)} />
        </div>
        <div className="flex flex-1 flex-col gap-1.5">
          <label htmlFor="sd-domain" className="text-sm font-medium">Your domain</label>
          <input id="sd-domain" className={inputClass} value={domain} maxLength={253} placeholder="yourcompany.com" onChange={(e) => setDomain(e.target.value)} />
        </div>
      </div>
      <button type="submit" className={`${primaryButton} self-start`} disabled={busy || !domain.trim()}>Add domain</button>
    </form>
  );
}

function DnsRecords({ records }: { records: DnsRecord[] }) {
  const purpose = { dkim: "Signs your email (DKIM) — required", return_path: "Bounce handling (Return-Path) — recommended" };
  return (
    <ul aria-label="DNS records" className="m-0 flex list-none flex-col gap-3 p-0">
      {records.map((r) => (
        <li key={r.purpose} className="flex flex-col gap-2 rounded-xl border border-line p-3">
          <div className="flex flex-wrap items-center gap-2 text-[13px]">
            <span className="rounded bg-surface-2 px-1.5 py-px font-mono font-semibold">{r.type}</span>
            <span className="text-muted">{purpose[r.purpose]}</span>
            <span className={`ml-auto font-semibold ${r.verified ? "text-success" : "text-warn"}`}>{r.verified ? "Verified" : "Not found yet"}</span>
          </div>
          <Field label={`${r.type} host`} value={r.host} />
          <Field label={`${r.type} value`} value={r.value} />
        </li>
      ))}
    </ul>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start gap-2">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-[12px] font-medium text-muted">{label.endsWith("host") ? "Host / name" : "Value"}</span>
        <code className="block rounded-md bg-bg px-2 py-1 font-mono text-[12px] [overflow-wrap:anywhere]">{value}</code>
      </div>
      <CopyButton value={value} label={label} />
    </div>
  );
}
