import { Link } from "@tanstack/react-router";
import { errorMessage } from "../../lib/api.ts";
import { useCurrentWorkspace, useSession } from "../../lib/session.ts";
import { useNotificationPreferences, useSetNotificationPreferences, type NotificationPreferences } from "../../lib/notifications.ts";

const card = "flex flex-col gap-3 rounded-2xl border border-line bg-surface p-5";

type Channel = "email_sla" | "slack_sla";
// `email_sla` / `slack_sla` switch a channel for every notification: SLA warnings and breaches, and assignments (ADR-051).
const SAVED: Record<Channel, [string, string]> = { email_sla: ["Notification emails are on.", "Notification emails are off."], slack_sla: ["Notification messages in Slack are on.", "Notification messages in Slack are off."] };

/** One delivery choice that saves at once; each channel has its own pending/saved state. */
function Toggle({ ws, prefs, channel, label, hint }: { ws: string | null; prefs: NotificationPreferences; channel: Channel; label: string; hint: string }) {
  const save = useSetNotificationPreferences(ws);
  const pending = save.isPending && save.variables && channel in save.variables ? (save.variables as Record<Channel, boolean>)[channel] : null;
  return (
    <>
      <label className="flex items-start gap-3 text-sm">
        <input
          type="checkbox"
          className="mt-1 h-4 w-4 accent-[var(--accent)]"
          checked={pending ?? prefs[channel]}
          disabled={save.isPending}
          onChange={(e) => save.mutate(channel === "email_sla" ? { email_sla: e.target.checked } : { slack_sla: e.target.checked })}
          aria-labelledby={`ntf-${channel}-label`}
          aria-describedby={`ntf-${channel}-hint`}
        />
        <span className="flex flex-col gap-0.5">
          <span id={`ntf-${channel}-label`} className="font-medium">{label}</span>
          <span id={`ntf-${channel}-hint`} className="text-[13px] text-muted">{hint}</span>
        </span>
      </label>
      <div aria-live="polite" className="empty:hidden">
        {save.isSuccess && <p role="status" className="m-0 text-sm text-success">{SAVED[channel][save.data[channel] ? 0 : 1]}</p>}
        {save.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(save.error)}</p>}
      </div>
    </>
  );
}

/** Settings › Notifications (T-402b-3a/3b, T-404c, FR-5.4, FR-3.4, ADR-048/049/051): your own delivery choices in this workspace. */
export function NotificationSettings() {
  const session = useSession();
  const { current } = useCurrentWorkspace(session.data);
  const wsId = current?.workspace_id ?? null;
  const prefs = useNotificationPreferences(wsId);
  const viewer = current?.role === "viewer";
  const admin = current?.role === "admin";
  const state = prefs.isPending ? (
    <p role="status" className="m-0 text-sm text-muted">Loading…</p>
  ) : prefs.isError ? (
    <p role="alert" className="m-0 text-sm text-danger">{errorMessage(prefs.error)}</p>
  ) : null;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-lg font-semibold">Notifications</h2>
        <p className="m-0 text-sm text-muted">
          Your own choices for {current?.name ?? "this workspace"}. You hear when someone else or a team's round-robin assigns an issue to you, and about
          SLA warnings and breaches on issues assigned to you; for an unassigned issue, its team does, and without a team every admin and agent.
        </p>
      </div>
      {viewer && <p className="m-0 rounded-[10px] bg-surface-2 px-3 py-2 text-sm text-muted">Viewers don't receive notifications: they can't be assigned issues.</p>}
      <section className={card} aria-labelledby="ntf-inapp">
        <h3 id="ntf-inapp" className="m-0 text-[15px] font-semibold">In the app</h3>
        <p className="m-0 text-sm text-muted">Always on: new notifications appear under the bell in the top bar.</p>
      </section>
      <section className={card} aria-labelledby="ntf-email">
        <h3 id="ntf-email" className="m-0 text-[15px] font-semibold">Email</h3>
        {state ?? (prefs.data && (
          <Toggle ws={wsId} prefs={prefs.data} channel="email_sla" label="Email me when an issue is assigned to me and about SLA warnings and breaches"
            hint={`Sent to ${prefs.data.email}. Every email has a link to stop them.`} />
        ))}
      </section>
      <section className={card} aria-labelledby="ntf-slack">
        <h3 id="ntf-slack" className="m-0 text-[15px] font-semibold">Slack</h3>
        {state ?? (prefs.data && (prefs.data.slack_connected ? (
          <>
            <Toggle ws={wsId} prefs={prefs.data} channel="slack_sla" label="Message me in Slack when an issue is assigned to me and about SLA warnings and breaches"
              hint={`A direct message from the Tickzy app to your Slack account with the address ${prefs.data.email}. Nothing is sent if that Slack workspace has no account with this address.`} />
            <p className="m-0 text-[13px] text-muted">Issues with a triage thread also get a short note about SLA warnings and breaches in that thread, for everyone in the triage channel.</p>
          </>
        ) : (
          <p className="m-0 text-sm text-muted">
            Slack isn't connected to {current?.name ?? "this workspace"}.{" "}
            {admin ? <Link to="/settings/slack" className="font-semibold text-accent-fg underline underline-offset-2">Connect Slack</Link> : "An admin can connect it in Settings."}
          </p>
        )))}
      </section>
    </div>
  );
}
