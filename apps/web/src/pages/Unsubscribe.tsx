import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation } from "@tanstack/react-query";
import { api, ApiError, errorMessage } from "../lib/api.ts";
import { AuthLayout, primaryButtonClass } from "./AuthLayout.tsx";

/** Reads `#w=…&t=…` once and drops it from the address bar (the token is a capability). */
function captureLink(): { workspace_id: string; token: string } | null {
  const p = new URLSearchParams(window.location.hash.slice(1));
  const w = p.get("w");
  const t = p.get("t");
  if (window.location.hash) history.replaceState(null, "", window.location.pathname);
  return w && t ? { workspace_id: w, token: t } : null;
}

/**
 * Unsubscribe link of a notification email (T-402b-3a, ADR-048; assignments too since T-404c, ADR-051). Works signed in or out. Nothing changes until the button is
 * pressed: link scanners and prefetchers open pages but do not press buttons.
 */
export function Unsubscribe() {
  const [link] = useState(captureLink);
  const stop = useMutation({ mutationFn: () => api<{ unsubscribed: true }>("/v1/notification-preferences/unsubscribe", { method: "POST", body: link! }) });
  const home = <Link to="/" className="text-sm font-semibold text-accent-fg no-underline">Go to Tickzy</Link>;

  if (!link || (stop.error instanceof ApiError && stop.error.status === 404)) {
    return <AuthLayout title="This link didn't work" subtitle="It is incomplete or no longer valid. You can change notification emails in Settings › Notifications.">{home}</AuthLayout>;
  }
  if (stop.isSuccess) {
    return (
      <AuthLayout title="Notification emails stopped" subtitle="You will no longer get emails about assignments or SLA warnings and breaches from this workspace. In-app notifications continue.">
        <p role="status" className="m-0 text-sm text-muted">Changed your mind? Turn them back on in Settings › Notifications.</p>
        <Link to="/settings/notifications" className="text-sm font-semibold text-accent-fg no-underline">Open notification settings</Link>
      </AuthLayout>
    );
  }
  return (
    <AuthLayout title="Stop notification emails?" subtitle="You will no longer get an email when an issue in this workspace is assigned to you or an SLA target is due soon or breached. In-app notifications continue.">
      {stop.isError && <p role="alert" className="m-0 text-sm text-danger">{errorMessage(stop.error)}</p>}
      <button type="button" className={primaryButtonClass} disabled={stop.isPending} onClick={() => stop.mutate()}>
        {stop.isPending ? "Stopping…" : "Stop notification emails"}
      </button>
      {home}
    </AuthLayout>
  );
}
