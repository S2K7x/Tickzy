import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, errorMessage } from "../../lib/api.ts";
import { useCurrentWorkspace, useSession } from "../../lib/session.ts";

const card = "rounded-2xl border border-line bg-surface";
const smallButton = "inline-flex h-9 items-center justify-center rounded-[10px] border border-line bg-surface px-3 text-[13px] font-semibold text-fg hover:bg-surface-2 disabled:opacity-60";
const primaryButton = "inline-flex h-11 items-center justify-center rounded-[10px] bg-primary px-4 text-sm font-semibold text-primary-fg disabled:opacity-60";
const input = "h-10 w-full rounded-[10px] border border-line bg-surface px-3 text-sm";

interface Install { loader_url: string; integrity: string }
interface Widget { id: string; key: string; name: string; greeting: string; allowed_origins: string[]; status: "active" | "disabled"; created_at: string }

const linesOf = (s: string) => s.split(/[\n,]/).map((l) => l.trim()).filter(Boolean);

/** Settings › Chat widget (FR-2.x, T-308a, ADR-043). Admins only. The embeddable script arrives with T-308b. */
export function WidgetSettings() {
  const session = useSession();
  const { current } = useCurrentWorkspace(session.data);
  const wsId = current?.workspace_id ?? null;
  const qc = useQueryClient();
  const key = ["widget", wsId];
  const q = useQuery({ queryKey: key, queryFn: () => api<{ configured: boolean; widget: Widget | null; install: Install | null }>("/v1/channels/widget", { workspaceId: wsId }), enabled: !!wsId && current?.role === "admin" });
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [draft, setDraft] = useState<{ name: string; greeting: string; origins: string } | null>(null);

  if (current && current.role !== "admin") {
    return (
      <div className="flex flex-col gap-2">
        <h2 className="m-0 text-lg font-semibold">Chat widget</h2>
        <p className="m-0 text-sm text-muted">Only admins can set up the chat widget.</p>
      </div>
    );
  }

  async function run(fn: () => Promise<void>) {
    setError(null);
    setNotice(null);
    setBusy(true);
    try { await fn(); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  const create = () => run(async () => {
    const res = await api<Widget & { secret: string }>("/v1/channels/widget", { method: "POST", workspaceId: wsId, body: {} });
    setSecret(res.secret);
    await qc.invalidateQueries({ queryKey: key });
  });
  const w = q.data?.widget ?? null;
  const d = draft ?? (w ? { name: w.name, greeting: w.greeting, origins: w.allowed_origins.join("\n") } : null);
  const save = () => run(async () => {
    if (!d) return;
    await api("/v1/channels/widget", { method: "PATCH", workspaceId: wsId, body: { name: d.name.trim(), greeting: d.greeting, allowed_origins: linesOf(d.origins) } });
    setDraft(null);
    await qc.invalidateQueries({ queryKey: key });
    setNotice("Widget saved.");
  });
  const toggle = () => run(async () => {
    await api("/v1/channels/widget", { method: "PATCH", workspaceId: wsId, body: { status: w?.status === "active" ? "disabled" : "active" } });
    await qc.invalidateQueries({ queryKey: key });
  });
  const reveal = () => run(async () => setSecret((await api<{ secret: string }>("/v1/channels/widget/secret/reveal", { method: "POST", workspaceId: wsId })).secret));
  const rotate = () => run(async () => {
    setSecret((await api<{ secret: string }>("/v1/channels/widget/secret/rotate", { method: "POST", workspaceId: wsId })).secret);
    setConfirmRotate(false);
    setNotice("New secret created. Signatures made with the old one no longer verify.");
  });

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-lg font-semibold">Chat widget</h2>
        <p className="m-0 text-sm text-muted">Let signed-in users of your product chat with your team. Conversations become issues like Slack and email do.</p>
      </div>
      <div aria-live="polite" className="empty:hidden">
        {notice && <p role="status" className="m-0 text-sm text-success">{notice}</p>}
        {error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}
      </div>
      {q.isPending && <p role="status" className="m-0 text-sm text-muted">Loading…</p>}
      {q.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(q.error)}</p>}
      {q.data && !q.data.configured && <p className="m-0 text-sm text-muted">The chat widget is not available on this server yet (no encryption key is configured for channel secrets).</p>}
      {q.data?.configured && !w && (
        <section className={`${card} flex flex-col gap-3 p-5`}>
          <p className="m-0 text-sm">Creating the widget gives you a public widget key and a private identity-verification secret for your backend.</p>
          <button type="button" className={`${primaryButton} self-start`} disabled={busy} onClick={() => void create()}>Create chat widget</button>
        </section>
      )}
      {w && d && (
        <>
          <section aria-labelledby="widget-heading" className={`${card} flex flex-col gap-4 p-5`}>
            <div className="flex flex-wrap items-center gap-2">
              <h3 id="widget-heading" className="m-0 text-[15px] font-semibold">Widget</h3>
              <span className={`rounded-full border px-2 py-px text-[12px] font-semibold ${w.status === "active" ? "border-success text-success" : "border-line text-muted"}`}>{w.status === "active" ? "Active" : "Disabled"}</span>
              <span className="flex-1" />
              <button type="button" className={smallButton} disabled={busy} onClick={() => void toggle()}>{w.status === "active" ? "Disable widget" : "Enable widget"}</button>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-[13px] font-semibold">Widget key (public)</span>
              <code className="self-start rounded-md bg-surface-2 px-2 py-1 text-[13px] [overflow-wrap:anywhere]">{w.key}</code>
            </div>
            <label className="flex flex-col gap-1 text-[13px] font-semibold">Name shown to visitors
              <input className={input} value={d.name} maxLength={80} onChange={(e) => setDraft({ ...d, name: e.target.value })} />
            </label>
            <label className="flex flex-col gap-1 text-[13px] font-semibold">Greeting
              <textarea className={`${input} h-20 py-2`} value={d.greeting} maxLength={300} placeholder="Hi! How can we help?" onChange={(e) => setDraft({ ...d, greeting: e.target.value })} />
            </label>
            <label className="flex flex-col gap-1 text-[13px] font-semibold">Allowed websites
              <textarea className={`${input} h-24 py-2 font-mono`} value={d.origins} aria-describedby="origins-help" placeholder="https://app.example.com"
                onChange={(e) => setDraft({ ...d, origins: e.target.value })} />
              <span id="origins-help" className="font-normal text-muted">One origin per line (https://…, no path). The widget will only load on these sites.</span>
            </label>
            <div className="flex gap-2">
              <button type="button" className={`${primaryButton} !h-9`} disabled={busy || !draft} onClick={() => void save()}>Save widget</button>
              {draft && <button type="button" className={smallButton} onClick={() => setDraft(null)}>Discard</button>}
            </div>
          </section>
          <section aria-labelledby="identity-heading" className={`${card} flex flex-col gap-3 p-5`}>
            <h3 id="identity-heading" className="m-0 text-[15px] font-semibold">Identity verification</h3>
            <p className="m-0 text-[13px] text-muted">
              Your backend signs each signed-in user's ID with this secret. Only verified users see their past conversations and are matched to your existing contacts; anyone else chats as an anonymous visitor.
              Keep the secret on your server: never put it in web pages or apps.
            </p>
            {secret ? (
              <code aria-label="Identity secret" className="self-start rounded-md bg-surface-2 px-2 py-1 text-[13px] [overflow-wrap:anywhere]">{secret}</code>
            ) : (
              <button type="button" className={`${smallButton} self-start`} disabled={busy} onClick={() => void reveal()}>Reveal secret</button>
            )}
            <pre tabIndex={0} aria-label="Signing example" className="m-0 overflow-x-auto rounded-md bg-surface-2 p-3 text-[12px]">{`// On your server (Node.js)
const user_hash = crypto.createHmac("sha256", TICKZY_WIDGET_SECRET)
  .update(user.id).digest("hex");`}</pre>
            <div className="flex flex-wrap gap-2">
              {confirmRotate ? (
                <>
                  <button type="button" className={`${smallButton} !border-danger !text-danger`} disabled={busy} onClick={() => void rotate()}>Confirm new secret</button>
                  <button type="button" className={smallButton} onClick={() => setConfirmRotate(false)}>Cancel</button>
                </>
              ) : (
                <button type="button" className={smallButton} onClick={() => setConfirmRotate(true)}>Create a new secret…</button>
              )}
            </div>
          </section>
          <InstallSection widget={w} install={q.data?.install ?? null} />
        </>
      )}
    </div>
  );
}

/** The snippet customers paste into their product (T-308b). The loader is pinned with Subresource Integrity. */
function InstallSection({ widget, install }: { widget: Widget; install: Install | null }) {
  const [copied, setCopied] = useState<string | null>(null);
  const snippet = install
    ? `<script src="${install.loader_url}" data-tickzy-key="${widget.key}"\n  integrity="${install.integrity}" crossorigin="anonymous" async></script>`
    : "";
  const identify = `// After your user signs in (values from your server):
window.Tickzy.identify({ user_id: "42", user_hash: "<hmac from your server>",
  email: "dana@example.com", name: "Dana" });
// When they sign out:
window.Tickzy.reset();`;
  async function copy(label: string, text: string) {
    try { await navigator.clipboard.writeText(text); setCopied(label); } catch { setCopied(null); }
  }
  return (
    <section aria-labelledby="install-heading" className={`${card} flex flex-col gap-3 p-5`}>
      <h3 id="install-heading" className="m-0 text-[15px] font-semibold">Install</h3>
      {!install && <p className="m-0 text-[13px] text-muted">The embeddable widget is not available on this server yet (no widget origin is configured).</p>}
      {install && (
        <>
          {widget.allowed_origins.length === 0 && (
            <p role="alert" className="m-0 text-[13px] font-semibold text-warn">Add at least one allowed website above: until then, browsers will not show the widget anywhere.</p>
          )}
          {widget.status === "disabled" && <p className="m-0 text-[13px] font-semibold text-warn">The widget is disabled: it shows "not available" until you enable it.</p>}
          <p className="m-0 text-[13px] text-muted">1. Add this before <code>&lt;/body&gt;</code> on every page of your product where people should be able to chat:</p>
          <pre tabIndex={0} aria-label="Install snippet" className="m-0 overflow-x-auto rounded-md bg-surface-2 p-3 text-[12px]">{snippet}</pre>
          <button type="button" className={`${smallButton} self-start`} onClick={() => void copy("snippet", snippet)}>Copy snippet</button>
          <p className="m-0 text-[13px] text-muted">2. Identify signed-in users so they keep their history and are matched to your contacts (the hash comes from your server, see Identity verification):</p>
          <pre tabIndex={0} aria-label="Identify example" className="m-0 overflow-x-auto rounded-md bg-surface-2 p-3 text-[12px]">{identify}</pre>
          <button type="button" className={`${smallButton} self-start`} onClick={() => void copy("identify", identify)}>Copy example</button>
          <div aria-live="polite" className="empty:hidden">{copied && <span role="status" className="text-[13px] text-success">Copied.</span>}</div>
        </>
      )}
    </section>
  );
}
