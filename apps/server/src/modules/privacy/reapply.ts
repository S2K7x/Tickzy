import { sql } from "drizzle-orm";
import { AppError } from "@tickzy/shared";
import { withWorkspace, type Db } from "@tickzy/db";
import { eraseContact } from "./erase-contact.ts";
import { runDueWorkspaceDeletions, type DeletionDeps } from "./deletion.ts";

/**
 * After a restore (T-608, ADR-064): a backup brings back what was erased since it was taken. `erasure_log` of the
 * database that was replaced says what; this does it again on the restored one, before anybody uses it
 * (docs/operations/runbooks/restore.md). Safe to repeat.
 */
export interface ErasureEntry { kind: "workspace" | "contact"; workspace_id: string; contact_id: string | null }

const keyOf = (e: ErasureEntry) => `${e.kind}:${e.workspace_id}:${e.contact_id ?? ""}`;

/** `owner`: a connection of the migration role; the app role cannot read the log. */
export async function readErasureLog(owner: Db): Promise<ErasureEntry[]> {
  return (await owner.execute(sql`SELECT kind, workspace_id, contact_id FROM erasure_log ORDER BY id`)).rows as unknown as ErasureEntry[];
}

export async function reapplyErasures(restored: { app: Db; owner: Db }, log: ErasureEntry[], deps: DeletionDeps): Promise<{ contacts: number; workspaces: number; left: string[] }> {
  const known = new Set((await readErasureLog(restored.owner)).map(keyOf));
  const missing = [...new Map(log.filter((e) => !known.has(keyOf(e))).map((e) => [keyOf(e), e])).values()];
  const result = { contacts: 0, workspaces: 0, left: [] as string[] };
  for (const e of missing.filter((m) => m.kind === "workspace")) {
    const due = await restored.owner.execute(sql`UPDATE workspaces SET deletion_requested_at = coalesce(deletion_requested_at, now()), delete_after = now() - interval '1 second' WHERE id = ${e.workspace_id}`);
    if (!due.rowCount) continue; // created after the backup was taken
    await runDueWorkspaceDeletions(restored.app, deps, 100);
    const still = await restored.owner.execute(sql`SELECT 1 FROM workspaces WHERE id = ${e.workspace_id}`);
    if (still.rowCount) result.left.push(e.workspace_id);
    else result.workspaces++;
  }
  for (const e of missing) {
    if (e.kind !== "contact" || !e.contact_id) continue;
    const contactId = e.contact_id;
    try {
      await withWorkspace(restored.app, { workspaceId: e.workspace_id }, (tx) => eraseContact(tx, e.workspace_id, contactId, { type: "system", id: null }));
      result.contacts++;
    } catch (err) {
      // Created after the backup was taken, or gone with their workspace: nothing came back.
      if (!(err instanceof AppError && err.code === "not_found")) throw err;
    }
  }
  return result;
}
