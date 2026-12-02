import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, errorMessage } from "../../lib/api.ts";
import { useCurrentWorkspace, useSession } from "../../lib/session.ts";

const card = "rounded-2xl border border-line bg-surface";
const smallButton = "inline-flex h-9 items-center justify-center rounded-[10px] border border-line bg-surface px-3 text-[13px] font-semibold text-fg hover:bg-surface-2 disabled:opacity-60";
const primaryButton = "inline-flex h-11 items-center justify-center rounded-[10px] bg-primary px-4 text-sm font-semibold text-primary-fg disabled:opacity-60";

interface SlackConnection { id: string; team_id: string; team_name: string; bot_user_id: string; scopes: string[]; connected_at: string }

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

/** Settings › Slack (FR-2.1, T-304a; ux-spec S10 "Channels/Slack"). Admins only. Channel selection arrives with T-304b. */
export function SlackSettings() {
  const session = useSession();
  const { current } = useCurrentWorkspace(session.data);
  const wsId = current?.workspace_id ?? null;
  const qc = useQueryClient();
  const params = new URLSearchParams(window.location.search);
  const outcomeKey = params.get("connected") ? "connected" : params.get("error");
  const [outcome] = useState(outcomeKey ? OUTCOME[outcomeKey] ?? OUTCOME.slack_error : null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const q = useQuery({
    queryKey: ["slack", wsId],
    queryFn: () => api<{ configured: boolean; connection: SlackConnection | null }>("/v1/channels/slack", { workspaceId: wsId }),
    enabled: !!wsId && current?.role === "admin",
  });

  if (current && current.role !== "admin") {
    return (
      <div className="flex flex-col gap-2">
        <h2 className="m-0 text-lg font-semibold">Slack</h2>
        <p className="m-0 text-sm text-muted">Only admins can connect Slack.</p>
      </div>
    );
  }

  async function connect() {
    setError(null);
    setBusy(true);
    try {
      const { url } = await api<{ url: string }>("/v1/channels/slack/install", { method: "POST", workspaceId: wsId });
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
            <p className="m-0 text-sm text-muted">Choosing which channels Tickzy listens to is not available yet; it arrives with the next update.</p>
            <div className="flex gap-2">
              {confirm ? (
                <>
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
    </div>
  );
}
