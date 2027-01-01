import { and, eq, gt, isNotNull, sql } from "drizzle-orm";
import { AppError, newId } from "@tickzy/shared";
import { schema, withWorkspace, type Db } from "@tickzy/db";
import type { MemberContext } from "../../http/auth.ts";
import type { EmailTransport } from "../../lib/email.ts";
import { workspaceFilePrefixes, type ObjectStore } from "../../lib/storage.ts";
import type { PostmarkAccountClient } from "../../lib/postmark-account.ts";
import type { SlackApi } from "../../lib/slack-api.ts";
import { connectionContext, type Vault } from "../../lib/vault.ts";

/**
 * Deleting a workspace (T-608, ADR-064, NFR-4). An admin asks for it by typing the workspace's name; it keeps working
 * for 14 days, every admin is told by email, and any admin can cancel. Then the worker removes the provider
 * registrations, the files and every row. Two weeks leave room for backups to run out within the 30 days of NFR-4's
 * live data; what backups still hold is covered in docs/operations/data-protection.md.
 */
export const WORKSPACE_DELETE_GRACE_DAYS = 14;

export interface DeletionDto { requested_at: string; delete_after: string }

async function adminEmails(db: Db, workspaceId: string): Promise<string[]> {
  return withWorkspace(db, { workspaceId }, async (tx) => (await tx.select({ email: schema.users.email }).from(schema.memberships)
    .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
    .where(and(eq(schema.memberships.role, "admin"), eq(schema.memberships.status, "active")))).map((r) => r.email));
}

export function createDeletionService(db: Db, deps: { email: EmailTransport; appOrigin: string; log: (msg: string, err: unknown) => void }) {
  /** The state is saved first; an email that cannot be sent never undoes it. */
  const tellAdmins = async (workspaceId: string, subject: string, text: string) => {
    for (const to of await adminEmails(db, workspaceId)) {
      await deps.email.send({ to, subject, text }).catch((err: unknown) => deps.log("workspace deletion email failed", err));
    }
  };
  const settings = `${deps.appOrigin}/settings/privacy`;
  return {
    async request(ctx: MemberContext, confirmName: string): Promise<DeletionDto> {
      const { ws, who } = await withWorkspace(db, ctx, async (tx) => {
        const [current] = await tx.select().from(schema.workspaces).for("update");
        if (!current) throw new AppError("not_found", "Workspace not found");
        if (confirmName.trim() !== current.name.trim()) throw new AppError("validation_failed", "The name does not match", [{ path: "body.confirm_name", issue: `Type “${current.name}” exactly` }]);
        if (current.deleteAfter) throw new AppError("conflict", "This workspace is already scheduled for deletion.");
        const [ws] = await tx.update(schema.workspaces).set({ deletionRequestedAt: sql`now()`, deletionRequestedBy: ctx.actor.id, deleteAfter: sql`now() + make_interval(days => ${WORKSPACE_DELETE_GRACE_DAYS})` })
          .where(eq(schema.workspaces.id, ctx.workspaceId)).returning();
        await tx.insert(schema.auditLog).values({ id: newId("auditLog"), workspaceId: ctx.workspaceId, actorType: ctx.actor.type, actorId: ctx.actor.id, action: "workspace.deletion_requested", targetType: "workspace", targetId: ctx.workspaceId, metadata: { delete_after: ws!.deleteAfter!.toISOString() } });
        const [u] = ctx.userId ? await tx.select({ name: schema.users.name, email: schema.users.email }).from(schema.users).where(eq(schema.users.id, ctx.userId)) : [];
        return { ws: ws!, who: u?.name || u?.email || "An API token" };
      });
      const day = ws.deleteAfter!.toISOString().slice(0, 10);
      await tellAdmins(ctx.workspaceId, `The Tickzy workspace ${ws.name} will be deleted on ${day}`,
        `${who} asked to delete the Tickzy workspace ${ws.name}.\n\nOn ${day} all its issues, messages, customers, files and settings are deleted for good. Until then it keeps working.\n\nTo keep the workspace, or to export its data first, open:\n${settings}`);
      return { requested_at: ws.deletionRequestedAt!.toISOString(), delete_after: ws.deleteAfter!.toISOString() };
    },

    async cancel(ctx: MemberContext): Promise<void> {
      const name = await withWorkspace(db, ctx, async (tx) => {
        const [ws] = await tx.update(schema.workspaces).set({ deletionRequestedAt: null, deletionRequestedBy: null, deleteAfter: null })
          // Once it is due the worker may already be removing files: too late.
          .where(and(eq(schema.workspaces.id, ctx.workspaceId), gt(schema.workspaces.deleteAfter, sql`now()`))).returning({ name: schema.workspaces.name });
        if (!ws) throw new AppError("conflict", "This workspace is not scheduled for deletion, or its deletion has already started.");
        await tx.insert(schema.auditLog).values({ id: newId("auditLog"), workspaceId: ctx.workspaceId, actorType: ctx.actor.type, actorId: ctx.actor.id, action: "workspace.deletion_cancelled", targetType: "workspace", targetId: ctx.workspaceId, metadata: {} });
        return ws.name;
      });
      await tellAdmins(ctx.workspaceId, `The Tickzy workspace ${name} will not be deleted`, `The deletion of the Tickzy workspace ${name} was cancelled. Nothing was removed.`);
    },
  };
}

export interface DeletionDeps {
  files: ObjectStore | null;
  slack: { api: SlackApi; vault: Vault } | null;
  postmarkAccount: PostmarkAccountClient | null;
  log: (msg: string, err?: unknown) => void;
}

/** Best effort: what the workspace registered with others. Only `log` hears about a provider that refuses or is down. */
async function releaseProviders(db: Db, workspaceId: string, deps: DeletionDeps): Promise<void> {
  const { connections, domains } = await withWorkspace(db, { workspaceId }, async (tx) => ({
    connections: await tx.select().from(schema.channelConnections).where(and(eq(schema.channelConnections.kind, "slack"), isNotNull(schema.channelConnections.credentialsEnc))),
    domains: await tx.select({ providerId: schema.sendingDomains.providerDomainId }).from(schema.sendingDomains),
  }));
  for (const c of connections) {
    if (!deps.slack || !c.credentialsEnc) continue;
    try {
      const { bot_token } = JSON.parse(deps.slack.vault.open(c.credentialsEnc, connectionContext(workspaceId, c.id))) as { bot_token: string };
      await deps.slack.api.appsUninstall(bot_token); // also ends the members' own Slack tokens
    } catch (err) { deps.log(`workspace ${workspaceId}: Slack could not be uninstalled; remove the app in Slack`, err); }
  }
  for (const d of domains) {
    if (!deps.postmarkAccount || d.providerId === null) continue;
    await deps.postmarkAccount.deleteDomain(d.providerId).catch((err: unknown) => deps.log(`workspace ${workspaceId}: sending domain ${d.providerId} could not be deleted at Postmark`, err));
  }
}

/** Worker: deletes every workspace whose grace period is over. One that fails is tried again at the next run. */
export async function runDueWorkspaceDeletions(db: Db, deps: DeletionDeps, limit = 5): Promise<number> {
  const due = (await db.execute(sql`SELECT workspace_id FROM workspace_deletions_due(${limit})`)).rows.map((r) => String(r.workspace_id));
  let done = 0;
  for (const id of due) {
    try {
      await releaseProviders(db, id, deps);
      const purge = async () => { if (deps.files) for (const p of workspaceFilePrefixes(id)) await deps.files.deletePrefix(p); };
      await purge(); // before the rows: if storage is down, the workspace stays due and nothing is forgotten
      const gone = (await db.execute(sql`SELECT delete_due_workspace(${id}) AS done`)).rows[0]?.done === true;
      if (!gone) continue; // cancelled meanwhile, or another worker did it
      await purge(); // a file that arrived in between
      done++;
      deps.log(`workspace ${id} deleted`);
    } catch (err) { deps.log(`workspace ${id} could not be deleted; will try again`, err); }
  }
  return done;
}
