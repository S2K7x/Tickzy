import { errorMessage } from "../../lib/api.ts";
import { useCurrentWorkspace, useSession } from "../../lib/session.ts";
import { useNotificationPreferences, useSetNotificationPreferences } from "../../lib/notifications.ts";

const card = "flex flex-col gap-3 rounded-2xl border border-line bg-surface p-5";

/** Settings › Notifications (T-402b-3a, FR-5.4, ADR-048): your own delivery choices in this workspace. */
export function NotificationSettings() {
  const session = useSession();
  const { current } = useCurrentWorkspace(session.data);
  const wsId = current?.workspace_id ?? null;
  const prefs = useNotificationPreferences(wsId);
  const save = useSetNotificationPreferences(wsId);
  const viewer = current?.role === "viewer";

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-lg font-semibold">Notifications</h2>
        <p className="m-0 text-sm text-muted">
          Your own choices for {current?.name ?? "this workspace"}. You hear about SLA warnings and breaches on issues assigned to you; for an unassigned
          issue, its team does, and without a team every admin and agent.
        </p>
      </div>
      {viewer && <p className="m-0 rounded-[10px] bg-surface-2 px-3 py-2 text-sm text-muted">Viewers don't receive SLA notifications.</p>}
      <section className={card} aria-labelledby="ntf-inapp">
        <h3 id="ntf-inapp" className="m-0 text-[15px] font-semibold">In the app</h3>
        <p className="m-0 text-sm text-muted">Always on: new notifications appear under the bell in the top bar.</p>
      </section>
      <section className={card} aria-labelledby="ntf-email">
        <h3 id="ntf-email" className="m-0 text-[15px] font-semibold">Email</h3>
        {prefs.isPending ? (
          <p role="status" className="m-0 text-sm text-muted">Loading…</p>
        ) : prefs.isError ? (
          <p role="alert" className="m-0 text-sm text-danger">{errorMessage(prefs.error)}</p>
        ) : (
          <label className="flex items-start gap-3 text-sm">
            <input
              type="checkbox"
              className="mt-1 h-4 w-4 accent-[var(--accent)]"
              checked={save.isPending && save.variables ? save.variables.email_sla : prefs.data.email_sla}
              disabled={save.isPending}
              onChange={(e) => save.mutate({ email_sla: e.target.checked })}
              aria-labelledby="ntf-email-label"
              aria-describedby="ntf-email-hint"
            />
            <span className="flex flex-col gap-0.5">
              <span id="ntf-email-label" className="font-medium">Email me SLA warnings and breaches</span>
              <span id="ntf-email-hint" className="text-[13px] text-muted">Sent to {prefs.data.email}. Every email has a link to stop them.</span>
            </span>
          </label>
        )}
        <div aria-live="polite" className="empty:hidden">
          {save.isSuccess && <p role="status" className="m-0 text-sm text-success">{save.data.email_sla ? "SLA emails are on." : "SLA emails are off."}</p>}
          {save.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(save.error)}</p>}
        </div>
      </section>
      <section className={card} aria-labelledby="ntf-slack">
        <h3 id="ntf-slack" className="m-0 text-[15px] font-semibold">Slack</h3>
        <p className="m-0 text-sm text-muted">Not available yet: SLA alerts in Slack are being built.</p>
      </section>
    </div>
  );
}
