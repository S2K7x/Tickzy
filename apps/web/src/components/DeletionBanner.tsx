import { Link } from "@tanstack/react-router";
import { longDate, useWorkspaceDetails } from "../lib/privacy.ts";

/** Everyone in a workspace that will be deleted sees when, on every screen; admins get the way to stop it (ADR-064). */
export function DeletionBanner({ ws, admin }: { ws: string | null; admin: boolean }) {
  const after = useWorkspaceDetails(ws).data?.delete_after;
  if (!after) return null;
  return (
    <p role="status" className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line bg-warn-soft px-4 py-2 text-[13px] text-fg md:px-8">
      <span>This workspace and everything in it will be deleted on <strong>{longDate(after)}</strong>.</span>
      {admin ? <Link to="/settings/privacy" className="font-semibold text-fg underline">Keep it or export the data</Link> : <span>An admin can cancel this.</span>}
    </p>
  );
}
