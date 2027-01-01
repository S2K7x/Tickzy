import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, errorMessage } from "../../lib/api.ts";
import { useCurrentWorkspace, useSession } from "../../lib/session.ts";
import { mySlackKey } from "../../lib/slack.ts";
import { MySlackAccount } from "./MySlackAccount.tsx";

const card = "rounded-2xl border border-line bg-surface";
const smallButton = "inline-flex h-9 items-center justify-center rounded-[10px] border border-line bg-surface px-3 text-[13px] font-semibold text-fg hover:bg-surface-2 disabled:opacity-60";
const primaryButton = "inline-flex h-11 items-center justify-center rounded-[10px] bg-primary px-4 text-sm font-semibold text-primary-fg disabled:opacity-60";

interface SlackConnection { id: string; team_id: string; team_name: string; bot_user_id: string; scopes: string[]; connected_at: string }
/** A disconnected Slack workspace whose data is erased after 30 days (ADR-044). */
interface PendingErasure { id: string; team_name: string; revoked_at: string | null; erase_after: string | null }

/** Messages for the outcome Slack's redirect brings back (`/settings/slack?connected=1|error=…`). */
const OUTCOME: Record<string, string> = {
  connected: "Slack is connected.",
  cancelled: "Connecting Slack was cancelled.",
  expired: "That attempt took too long (over 10 minutes). Please try again.",
  invalid_state: "That attempt could not be verified (it may have been started in another browser or by someone else). Please try again.",
  forbidden: "Only admins of this workspace can connect Slack.",
  taken: "That Slack workspace is already connected to another Tickzy workspace.",
  other_team: "This workspace is already connected to a different Slack workspace. Disconnect it first.",
  enterprise: "Organisation-wide (Enterprise Grid) installs are not supported yet. Install Tickzy into a single Slack workspace.",
  slack_error: "Slack did not complete the connection. Please try again.",
};

/**
 * Settings › Slack (FR-2.1, T-304a/T-304b; ux-spec S10 "Channels/Slack"). Admins only.
 * Also onboarding step 2 (S11, T-309): `returnTo="setup"` brings Slack's redirect back to /setup.
 */
export function SlackSettings({ returnTo }: { returnTo?: "setup" } = {}) {
  const session = useSession();
  const { current } = useCurrentWorkspace(session.data);
  const wsId = current?.workspace_id ?? null;
  const qc = useQueryClient();
  const params = new URLSearchParams(window.location.search);
  const outcomeKey = params.get("connected") ? "connected" : params.get("error");
  const [outcome] = useState(outcomeKey ? OUTCOME[outcomeKey] ?? OUTCOME.slack_error : null);
  // Shown once: drop ?connected/?error from the address so a reload does not repeat it (other parameters stay).
  useEffect(() => {
    if (!outcomeKey) return;
    const rest = new URLSearchParams(window.location.search);
    rest.delete("connected");
    rest.delete("error");
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${rest.size ? `?${rest}` : ""}`);
  }, [outcomeKey]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const q = useQuery({
    queryKey: ["slack", wsId],
    queryFn: () => api<{ configured: boolean; connection: SlackConnection | null; pending_erasure: PendingErasure[] }>("/v1/channels/slack", { workspaceId: wsId }),
    enabled: !!wsId && current?.role === "admin",
  });

  if (current && current.role !== "admin") {
    return (
      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-1">
          <h2 className="m-0 text-lg font-semibold">Slack</h2>
          <p className="m-0 text-sm text-muted">Only admins can connect Slack and choose its channels.</p>
        </div>
        {current.role === "agent" && <MySlackAccount wsId={wsId} role={current.role} />}
      </div>
    );
  }

  async function connect() {
    setError(null);
    setBusy(true);
    try {
      const { url } = await api<{ url: string }>("/v1/channels/slack/install", { method: "POST", workspaceId: wsId, ...(returnTo ? { body: { return_to: returnTo } } : {}) });
      window.location.assign(url);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }
  async function disconnect() {
    setError(null);
    setBusy(true);
    try {
      await api("/v1/channels/slack", { method: "DELETE", workspaceId: wsId });
      await qc.invalidateQueries({ queryKey: ["slack", wsId] });
      await qc.invalidateQueries({ queryKey: mySlackKey(wsId) });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  }

  const c = q.data?.connection ?? null;
  const ok = outcomeKey === "connected";
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-lg font-semibold">Slack</h2>
        <p className="m-0 text-sm text-muted">Connect your Slack workspace to turn messages in your customers' shared channels into issues and reply from Tickzy.</p>
      </div>
      <div aria-live="polite" className="empty:hidden">
        {outcome && <p role={ok ? "status" : "alert"} className={`m-0 text-sm ${ok ? "text-success" : "text-danger"}`}>{outcome}</p>}
        {error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}
      </div>
      <section aria-labelledby="slack-heading" className={`${card} flex flex-col gap-4 p-5`}>
        <h3 id="slack-heading" className="m-0 text-[15px] font-semibold">Connection</h3>
        {q.isPending && <p role="status" className="m-0 text-sm text-muted">Loading…</p>}
        {q.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(q.error)}</p>}
        {q.data && !q.data.configured && <p className="m-0 text-sm text-muted">Slack is not available on this server yet (no Slack app is configured).</p>}
        {q.data?.configured && !c && (
          <>
            <p className="m-0 text-sm">Tickzy asks only for what it needs: read channel lists and messages where it is invited, post replies, and look up who wrote a message. Tokens are stored encrypted.</p>
            <p className="m-0 text-sm text-muted">By connecting, you allow Tickzy to store the messages and files of the channels you enable, with their authors' names and email addresses, for your team to answer. They are never used to train AI models, and are erased 30 days after you disconnect.</p>
            <button type="button" className={`${primaryButton} self-start`} disabled={busy} onClick={() => void connect()}>Connect Slack</button>
          </>
        )}
        {c && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold">{c.team_name}</span>
              <span className="rounded-full border border-success px-2 py-px text-[12px] font-semibold text-success">Connected</span>
              <span className="text-[13px] text-muted">since {new Date(c.connected_at).toLocaleDateString()}</span>
            </div>
            <div className="flex flex-wrap gap-2">
              {confirm ? (
                <>
                  <p className="m-0 basis-full text-[13px] text-muted">Tickzy stops receiving and sending Slack messages. What it received from Slack is erased after 30 days unless you connect this Slack workspace again.</p>
                  <button type="button" className={`${smallButton} !border-danger !text-danger`} disabled={busy} onClick={() => void disconnect()}>Confirm disconnect</button>
                  <button type="button" className={smallButton} onClick={() => setConfirm(false)}>Cancel</button>
                </>
              ) : (
                <button type="button" className={smallButton} onClick={() => setConfirm(true)}>Disconnect Slack</button>
              )}
            </div>
          </>
        )}
      </section>
      {wsId && (q.data?.pending_erasure ?? []).map((p) => <PendingErasureNotice key={p.id} wsId={wsId} pending={p} reconnectable={!c} />)}
      {c && !returnTo && <MySlackAccount wsId={wsId} role={current?.role} />}
      {c && wsId && <ChannelsSection wsId={wsId} />}
    </div>
  );
}

/**
 * Data from a disconnected Slack workspace (ADR-044): when it will be erased, how to keep it (reconnect the same
 * Slack workspace), and erasing it at once after confirmation.
 */
function PendingErasureNotice({ wsId, pending, reconnectable }: { wsId: string; pending: PendingErasure; reconnectable: boolean }) {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = pending.team_name || "a disconnected Slack workspace";
  const when = pending.erase_after ? new Date(pending.erase_after).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" }) : null;
  async function erase() {
    setError(null);
    setBusy(true);
    try {
      await api("/v1/channels/slack/erase", { method: "POST", workspaceId: wsId, body: { connection_id: pending.id } });
      await qc.invalidateQueries({ queryKey: ["slack", wsId] });
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }
  const headingId = `erase-${pending.id}`;
  return (
    <section aria-labelledby={headingId} className={`${card} flex flex-col gap-3 !border-warn p-5`}>
      <h3 id={headingId} className="m-0 text-[15px] font-semibold">Slack data from {name} will be erased</h3>
      <p className="m-0 text-sm">
        Slack was disconnected{pending.revoked_at ? ` on ${new Date(pending.revoked_at).toLocaleDateString()}` : ""}. {when ? <>On <strong>{when}</strong>, </> : "Soon, "}
        Tickzy erases what it received from that Slack workspace: message text, the titles of issues opened from Slack, and the names and emails of people known only from Slack.
        Issues, replies written in Tickzy and contacts known from email stay.
      </p>
      {reconnectable && <p className="m-0 text-[13px] text-muted">To keep it, connect the same Slack workspace again before then.</p>}
      <div className="flex flex-wrap gap-2">
        {confirm ? (
          <>
            <button type="button" className={`${smallButton} !border-danger !text-danger`} disabled={busy} onClick={() => void erase()}>Erase now — this cannot be undone</button>
            <button type="button" className={smallButton} onClick={() => setConfirm(false)}>Cancel</button>
          </>
        ) : (
          <button type="button" className={smallButton} onClick={() => setConfirm(true)}>Erase now…</button>
        )}
      </div>
      {error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}
    </section>
  );
}

type EndpointType = "customer" | "community" | "internal" | "triage";
interface SlackChannel {
  slack_channel_id: string; name: string; is_private: boolean; is_member: boolean; is_ext_shared: boolean;
  endpoint: { id: string; endpoint_type: EndpointType; default_account_id: string | null; status: "active" | "disabled";
    ingestion_mode?: Mode; emoji?: string; emoji_customers?: boolean } | null;
}
type Mode = "thread" | "time" | "emoji";
interface Draft { enabled: boolean; type: EndpointType; account: string | null; mode: Mode; emoji: string; emojiCustomers: boolean }
/** How messages become issues (ADR-042, FR-2.3). */
const MODE_LABEL: Record<Mode, string> = {
  thread: "One issue per Slack thread",
  time: "Group messages by time (1–2 h)",
  emoji: "Only on emoji reaction",
};
const TYPE_LABEL: Record<EndpointType, string> = { customer: "Customer", community: "Community", internal: "Internal", triage: "Triage" };

const initial = (ch: SlackChannel): Draft => ({
  enabled: ch.endpoint?.status === "active",
  type: ch.endpoint?.endpoint_type ?? (ch.is_ext_shared ? "customer" : "internal"),
  account: ch.endpoint?.default_account_id ?? null,
  mode: ch.endpoint?.ingestion_mode ?? "thread",
  emoji: ch.endpoint?.emoji ?? "ticket",
  emojiCustomers: ch.endpoint?.emoji_customers ?? false,
});
const forCustomers = (t: EndpointType) => t === "customer" || t === "community";

/** Which channels Tickzy listens to, and what each is for (FR-2.1, T-304b). Changes are saved together. */
function ChannelsSection({ wsId }: { wsId: string }) {
  const qc = useQueryClient();
  const key = ["slack-channels", wsId];
  const q = useQuery({ queryKey: key, queryFn: () => api<{ data: SlackChannel[]; truncated: boolean }>("/v1/channels/slack/channels", { workspaceId: wsId }) });
  const accounts = useQuery({ queryKey: ["accounts-picker", wsId], queryFn: () => api<{ data: { id: string; name: string }[]; next_cursor: string | null }>("/v1/accounts?limit=100", { workspaceId: wsId }) });
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const channels = q.data?.data ?? [];
  const draftOf = (ch: SlackChannel) => drafts[ch.slack_channel_id] ?? initial(ch);
  const changed = channels.filter((ch) => JSON.stringify(draftOf(ch)) !== JSON.stringify(initial(ch)));
  const set = (ch: SlackChannel, patch: Partial<Draft>) => setDrafts((d) => ({ ...d, [ch.slack_channel_id]: { ...draftOf(ch), ...patch } }));

  async function save() {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await api("/v1/channels/slack/channels", { method: "PATCH", workspaceId: wsId, body: { channels: changed.map((ch) => {
        const d = draftOf(ch);
        return { slack_channel_id: ch.slack_channel_id, enabled: d.enabled, endpoint_type: d.type, default_account_id: d.type === "customer" ? d.account : null,
          ...(forCustomers(d.type) ? { ingestion_mode: d.mode, emoji: d.emoji.trim().replace(/^:|:$/g, "") || "ticket", emoji_customers: d.emojiCustomers } : {}) };
      }) } });
      setDrafts({});
      await qc.invalidateQueries({ queryKey: key });
      setNotice("Channels saved.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const shared = channels.filter((ch) => ch.is_ext_shared && !draftOf(ch).enabled);
  return (
    <section aria-labelledby="channels-heading" className={card}>
      <div className="flex flex-col gap-1 border-b border-line px-5 py-3">
        <h3 id="channels-heading" className="m-0 text-[15px] font-semibold">Channels</h3>
        <p className="m-0 text-[13px] text-muted">
          Choose the channels Tickzy listens to. <strong>Customer</strong> channels (usually Slack Connect channels shared with one customer) become issues for that customer;
          <strong> Internal</strong> and <strong>Triage</strong> channels are for your team and can never be shared with another organisation.
        </p>
      </div>
      {q.isPending && <p role="status" className="m-0 px-5 py-4 text-sm text-muted">Loading channels from Slack…</p>}
      {q.isError && <p role="alert" className="m-0 px-5 py-4 text-sm text-danger">{errorMessage(q.error)}</p>}
      {q.data && channels.length === 0 && <p className="m-0 px-5 py-4 text-sm text-muted">Slack shows no channels to Tickzy yet. Invite it to a channel with <code>/invite @Tickzy</code>, then refresh.</p>}
      {shared.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-5 py-3">
          <button type="button" className={smallButton} onClick={() => shared.forEach((ch) => set(ch, { enabled: true, type: "customer" }))}>
            Listen to all {shared.length} Slack Connect channel{shared.length === 1 ? "" : "s"} as Customer
          </button>
        </div>
      )}
      <ul aria-label="Slack channels" className="m-0 list-none p-0">
        {channels.map((ch) => {
          const d = draftOf(ch);
          const id = `ch-${ch.slack_channel_id}`;
          return (
            <li key={ch.slack_channel_id} className="flex flex-wrap items-center gap-3 border-b border-line px-5 py-3 last:border-b-0">
              <label className="flex min-w-0 flex-1 basis-60 items-start gap-2.5">
                <input type="checkbox" className="mt-1 h-4 w-4 accent-[var(--accent)]" checked={d.enabled} onChange={(e) => set(ch, { enabled: e.target.checked })} />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-sm font-semibold [overflow-wrap:anywhere]">{ch.is_private ? "🔒 " : "#"}{ch.name}</span>
                  <span className="flex flex-wrap gap-1.5 text-[12px]">
                    {ch.is_ext_shared && <span className="rounded-full border border-accent px-1.5 font-semibold text-accent-fg">Slack Connect</span>}
                    {!ch.is_member && <span className="font-semibold text-warn">Tickzy is not in this channel: type /invite @Tickzy in it</span>}
                  </span>
                </span>
              </label>
              {d.enabled && (
                <div className="flex flex-wrap gap-2">
                  <label htmlFor={`${id}-type`} className="sr-only">Type of #{ch.name}</label>
                  <select id={`${id}-type`} className="h-9 rounded-[10px] border border-line bg-surface px-2 text-[13px]" value={d.type}
                    onChange={(e) => set(ch, { type: e.target.value as EndpointType })}>
                    {(Object.keys(TYPE_LABEL) as EndpointType[]).map((t) => (
                      <option key={t} value={t} disabled={ch.is_ext_shared && (t === "internal" || t === "triage")}>{TYPE_LABEL[t]}</option>
                    ))}
                  </select>
                  {d.type === "customer" && (
                    <>
                      <label htmlFor={`${id}-acc`} className="sr-only">Customer account of #{ch.name}</label>
                      <select id={`${id}-acc`} className="h-9 max-w-[14rem] rounded-[10px] border border-line bg-surface px-2 text-[13px]" value={d.account ?? ""}
                        onChange={(e) => set(ch, { account: e.target.value || null })}>
                        <option value="">No account (decide per message)</option>
                        {accounts.data?.data.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                      </select>
                    </>
                  )}
                  {forCustomers(d.type) && (
                    <>
                      <label htmlFor={`${id}-mode`} className="sr-only">How messages in #{ch.name} become issues</label>
                      <select id={`${id}-mode`} title="Group by time: the same person within 2 h, or someone else within 1 h, until your team replies." className="h-9 max-w-[18rem] rounded-[10px] border border-line bg-surface px-2 text-[13px]" value={d.mode}
                        onChange={(e) => set(ch, { mode: e.target.value as Mode })}>
                        {(Object.keys(MODE_LABEL) as Mode[]).map((m) => <option key={m} value={m}>{MODE_LABEL[m]}</option>)}
                      </select>
                    </>
                  )}
                  {forCustomers(d.type) && d.mode === "emoji" && (
                    <div className="flex basis-full flex-wrap items-center gap-2 text-[13px]">
                      <label htmlFor={`${id}-emoji`}>Emoji</label>
                      <input id={`${id}-emoji`} className="h-9 w-32 rounded-[10px] border border-line bg-surface px-2" value={d.emoji} maxLength={60}
                        onChange={(e) => set(ch, { emoji: e.target.value })} aria-describedby={`${id}-emoji-help`} />
                      <label className="flex items-center gap-1.5">
                        <input type="checkbox" className="h-4 w-4 accent-[var(--accent)]" checked={d.emojiCustomers} onChange={(e) => set(ch, { emojiCustomers: e.target.checked })} />
                        Customers can react too
                      </label>
                      <span id={`${id}-emoji-help`} className="basis-full text-muted">A message becomes an issue when your team reacts with :{d.emoji.replace(/^:|:$/g, "") || "ticket"}:. Replies in its thread join it.</span>
                    </div>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {q.data?.truncated && <p className="m-0 px-5 py-3 text-[13px] text-muted">Showing the first 4,000 channels Slack returned.</p>}
      {accounts.data?.next_cursor && <p className="m-0 px-5 py-3 text-[13px] text-muted">Only the first 100 accounts are offered here.</p>}
      <div className="sticky bottom-0 flex flex-wrap items-center gap-2 rounded-b-2xl border-t border-line bg-surface px-5 py-3">
        <button type="button" className={smallButton} onClick={() => void qc.invalidateQueries({ queryKey: key })}>Refresh from Slack</button>
        <span className="flex-1" />
        <div aria-live="polite" className="empty:hidden">
          {notice && !changed.length && <span role="status" className="text-sm text-success">{notice}</span>}
          {error && <span role="alert" className="text-sm text-danger">{error}</span>}
        </div>
        {changed.length > 0 && (
          <>
            <span className="text-[13px] text-muted">{changed.length} unsaved change{changed.length === 1 ? "" : "s"}</span>
            <button type="button" className={smallButton} onClick={() => setDrafts({})}>Discard</button>
            <button type="button" className={`${primaryButton} !h-9`} disabled={busy} onClick={() => void save()}>Save channels</button>
          </>
        )}
      </div>
    </section>
  );
}
