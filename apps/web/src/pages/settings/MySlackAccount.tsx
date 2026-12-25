import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, errorMessage } from "../../lib/api.ts";
import { mySlackKey, useMySlack } from "../../lib/slack.ts";

const button = "inline-flex h-9 items-center justify-center self-start rounded-[10px] border border-line bg-surface px-3 text-[13px] font-semibold text-fg hover:bg-surface-2 disabled:opacity-60";

/** Outcome of Slack's redirect (`/settings/slack?member=…`). */
const OUTCOME: Record<string, string> = {
  connected: "Your Slack account is connected. Your replies are now sent as you.",
  cancelled: "Connecting your Slack account was cancelled.",
  expired: "That attempt took too long (over 10 minutes). Please try again.",
  invalid_state: "That attempt could not be verified (it may have been started in another browser or by someone else). Please try again.",
  forbidden: "You cannot reply to customers in this workspace.",
  wrong_workspace: "That was a different Slack workspace, or a guest account. Choose the Slack workspace that is connected to Tickzy, with your own member account.",
  taken: "Another member already replies with that Slack account.",
  not_connected: "Slack is not connected to this workspace any more.",
  enterprise: "Organisation-wide (Enterprise Grid) approvals are not supported yet. Choose a single Slack workspace.",
  slack_error: "Slack did not complete the connection. Please try again.",
};

/** Settings › Slack › Reply as yourself (T-306b, FR-2.4, ADR-056): each admin and agent for themselves. */
export function MySlackAccount({ wsId, role }: { wsId: string | null; role: string | undefined }) {
  const qc = useQueryClient();
  const q = useMySlack(wsId, role);
  const [outcome, setOutcome] = useState(() => new URLSearchParams(window.location.search).get("member"));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    // Shown once: a reload does not repeat it.
    const rest = new URLSearchParams(window.location.search);
    if (!rest.has("member")) return;
    rest.delete("member");
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${rest.size ? `?${rest}` : ""}`);
  }, []);

  async function run(action: () => Promise<void>) {
    setError(null);
    setOutcome(null);
    setBusy(true);
    try { await action(); } catch (err) { setError(errorMessage(err)); setBusy(false); }
  }
  const connect = () => run(async () => {
    const { url } = await api<{ url: string }>("/v1/channels/slack/me/connect", { method: "POST", workspaceId: wsId });
    window.location.assign(url);
  });
  const disconnect = () => run(async () => {
    await api("/v1/channels/slack/me", { method: "DELETE", workspaceId: wsId });
    await qc.invalidateQueries({ queryKey: mySlackKey(wsId) });
    setBusy(false);
  });

  const me = q.data;
  return (
    <section aria-labelledby="my-slack" className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-5">
      <h3 id="my-slack" className="m-0 text-[15px] font-semibold">Reply as yourself</h3>
      <div aria-live="polite" className="empty:hidden">
        {outcome && <p role={outcome === "connected" ? "status" : "alert"} className={`m-0 text-sm ${outcome === "connected" ? "text-success" : "text-danger"}`}>{OUTCOME[outcome] ?? OUTCOME.slack_error}</p>}
        {error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}
      </div>
      {q.isPending && <p role="status" className="m-0 text-sm text-muted">Loading…</p>}
      {q.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(q.error)}</p>}
      {me && !me.available && <p className="m-0 text-sm text-muted">Available once an admin has connected Slack to this workspace.</p>}
      {me?.available && !me.account && (
        <>
          <p className="m-0 text-sm">
            Your replies in Slack come from the Tickzy app with your name on them. Connect your own account in {me.team_name || "Slack"} to send them as you.
            Tickzy may then only post for you: it cannot read your messages or channels, and it posts only the replies you write here.
          </p>
          <button type="button" className={button} disabled={busy} onClick={() => void connect()}>Connect my Slack account</button>
        </>
      )}
      {me?.account && (
        <>
          <p className="m-0 text-sm">Your replies are sent as <strong>{me.account.name}</strong> in {me.team_name || "Slack"}.</p>
          <p className="m-0 text-[13px] text-muted">In a channel you are not a member of, a reply is sent by the Tickzy app with your name instead.</p>
          <button type="button" className={button} disabled={busy} onClick={() => void disconnect()}>Stop replying as myself</button>
        </>
      )}
    </section>
  );
}
