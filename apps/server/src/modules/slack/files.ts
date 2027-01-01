import { and, eq, isNotNull } from "drizzle-orm";
import { newId } from "@tickzy/shared";
import { schema, withWorkspace, type Db, type Tx } from "@tickzy/db";
import { SlackApiError, type SlackApi } from "../../lib/slack-api.ts";
import { SlackFileError, type SlackFileDownload } from "../../lib/slack-files.ts";
import { slackFileKey, workspaceFilePrefixes, type ObjectStore } from "../../lib/storage.ts";
import { connectionContext, type Vault } from "../../lib/vault.ts";
import { MAX_ATTACHMENT_BYTES, safeFilename } from "../email/inbound-channel.ts";

/**
 * Files shared in Slack (T-305b-2b, ADR-036 amendment). The event names the file; its message is recorded at once with
 * an `importing` attachment, and a worker job (outside any transaction) asks Slack for the file, downloads it through
 * the SSRF guard into object storage and hands it to the same virus scan and signed downloads as email attachments.
 */
export interface SlackFileRef { id?: string; name?: string; mimetype?: string; size?: number; deleted?: boolean }

const FILE_ID = /^F[A-Z0-9]{2,40}$/;
const MAX_FILES = 20;

/** What is kept of an event's `files`: ids and display facts. Slack Connect files have only an id. Never URLs. */
export function trimFiles(files: unknown): SlackFileRef[] | undefined {
  if (!Array.isArray(files) || !files.length) return undefined;
  return files.slice(0, MAX_FILES).map((raw) => {
    const f = (raw ?? {}) as Record<string, unknown>;
    return {
      ...(typeof f.id === "string" && FILE_ID.test(f.id) ? { id: f.id } : {}),
      ...(typeof f.name === "string" && f.name.trim() ? { name: f.name.slice(0, 200) } : {}),
      mimetype: String(f.mimetype ?? "").slice(0, 100), size: Math.max(0, Math.floor(Number(f.size) || 0)),
      ...(f.mode === "tombstone" ? { deleted: true } : {}),
    };
  });
}

/** Message text when someone shares files without writing anything. */
export function filesText(files: SlackFileRef[]): string {
  if (files.every((f) => f.name)) return files.map((f) => `[file: ${f.name}]`).join("\n");
  return files.length === 1 ? "Shared a file" : `Shared ${files.length} files`;
}

/** One attachment per shared file, in the message's transaction; importable ones are queued for download. */
export async function recordSlackFiles(tx: Tx, workspaceId: string, m: { connectionId: string; messageId: string; files: SlackFileRef[] | undefined; storage: boolean }): Promise<void> {
  if (!m.files?.length) return;
  const rows = m.files.map((f, position) => {
    const refused = f.deleted ? "Deleted in Slack." : !m.storage ? "File storage is not configured." : !f.id ? "Slack did not identify the file."
      : (f.size ?? 0) > MAX_ATTACHMENT_BYTES ? "Larger than 25 MB." : null;
    return {
      id: newId("attachment"), workspaceId, messageId: m.messageId, position, filename: f.name ? safeFilename(f.name) : "file",
      mime: f.mimetype || "application/octet-stream", size: f.size ?? 0, providerFileId: f.id ?? null,
      scanState: refused ? "not_stored" as const : "importing" as const, scanDetail: refused,
    };
  });
  await tx.insert(schema.attachments).values(rows);
  const importing = rows.filter((r) => r.scanState === "importing");
  if (importing.length) {
    await tx.insert(schema.outbox).values(importing.map((r) => ({ workspaceId, type: "attachment.import_requested",
      payload: { attachment_id: r.id, message_id: m.messageId, connection_id: m.connectionId } })));
  }
}

/** Objects are deleted by the worker after this transaction commits (the API role may have no storage access). */
async function purgeObjects(tx: Tx, workspaceId: string, keys: (string | null)[]): Promise<void> {
  const stored = keys.filter((k): k is string => !!k);
  if (stored.length) await tx.insert(schema.outbox).values({ workspaceId, type: "attachment.purge_requested", payload: { keys: stored } });
}

/** The message was deleted in Slack: its files go too. */
export async function removeMessageFiles(tx: Tx, workspaceId: string, messageId: string): Promise<void> {
  const gone = await tx.delete(schema.attachments).where(eq(schema.attachments.messageId, messageId)).returning({ key: schema.attachments.objectKey });
  await purgeObjects(tx, workspaceId, gone.map((g) => g.key));
}

/** Files Slack reports as deleted in an edited message: bytes erased, the row says why. Returns whether any changed. */
export async function removeDeletedFiles(tx: Tx, workspaceId: string, messageId: string, files: SlackFileRef[] | undefined): Promise<boolean> {
  let changed = false;
  for (const f of files ?? []) {
    if (!f.deleted || !f.id) continue;
    const mine = and(eq(schema.attachments.messageId, messageId), eq(schema.attachments.providerFileId, f.id));
    // Locked, so an import finishing at the same moment either committed its key already or finds the row no longer importing.
    const rows = await tx.select().from(schema.attachments).where(mine).for("update");
    const live = rows.filter((r) => r.objectKey || r.scanState === "importing");
    if (!live.length) continue;
    await tx.update(schema.attachments).set({ scanState: "not_stored", objectKey: null, sha256: null, detectedType: null, scanDetail: "Deleted in Slack." }).where(mine);
    await purgeObjects(tx, workspaceId, live.map((r) => r.objectKey));
    changed = true;
  }
  return changed;
}

/** Slack's answers that will not change on a retry, in words for the agent. */
const REFUSED: Record<string, string> = {
  missing_scope: "Tickzy may not read files in this Slack workspace. An admin must disconnect and connect Slack again.",
  file_not_found: "The file no longer exists in Slack.", file_deleted: "Deleted in Slack.",
  not_visible: "Slack did not allow Tickzy to read the file.", access_denied: "Slack did not allow Tickzy to read the file.",
  team_access_not_granted: "Slack did not allow Tickzy to read the file.",
  invalid_auth: "Slack is no longer connected.", token_revoked: "Slack is no longer connected.", account_inactive: "Slack is no longer connected.", not_authed: "Slack is no longer connected.",
};
const refusal = (err: unknown) => (err instanceof SlackFileError ? err.message : err instanceof SlackApiError ? REFUSED[err.error] : undefined);

export interface SlackFileImportDeps { db: Db; api: SlackApi; vault: Vault; download: SlackFileDownload; store: ObjectStore; scanner: boolean; log: (msg: string, err?: unknown) => void }

/** Worker (`import-slack-file`): transient failures are rethrown for the queue's retry; the last one is recorded. */
export async function importSlackFile(deps: SlackFileImportDeps, job: { workspaceId: string; attachmentId: string; connectionId: string; finalAttempt: boolean }): Promise<"imported" | "not_stored" | "skipped"> {
  const ctx = { workspaceId: job.workspaceId };
  const loaded = await withWorkspace(deps.db, ctx, async (tx) => {
    const [att] = await tx.select().from(schema.attachments).where(eq(schema.attachments.id, job.attachmentId));
    const [conn] = await tx.select().from(schema.channelConnections).where(and(eq(schema.channelConnections.id, job.connectionId),
      eq(schema.channelConnections.kind, "slack"), eq(schema.channelConnections.status, "active"), isNotNull(schema.channelConnections.credentialsEnc)));
    return { att, conn };
  });
  const { att, conn } = loaded;
  if (!att || att.scanState !== "importing" || !att.providerFileId) return "skipped";
  // Only a row that is still importing moves on: a delete or erasure that happened meanwhile wins.
  const finish = (set: Partial<typeof schema.attachments.$inferInsert>) => withWorkspace(deps.db, ctx, async (tx) => {
    const updated = await tx.update(schema.attachments).set(set).where(and(eq(schema.attachments.id, att.id), eq(schema.attachments.scanState, "importing"))).returning({ id: schema.attachments.id });
    if (!updated.length) return false;
    const [m] = await tx.select({ issueId: schema.messages.issueId }).from(schema.messages).where(eq(schema.messages.id, att.messageId));
    await tx.insert(schema.outbox).values({ workspaceId: job.workspaceId, type: "attachment.imported", payload: { attachment_id: att.id, message_id: att.messageId, issue_id: m?.issueId ?? null, state: set.scanState } });
    if (set.scanState === "pending") await tx.insert(schema.outbox).values({ workspaceId: job.workspaceId, type: "attachment.received", payload: { attachment_id: att.id, message_id: att.messageId } });
    return true;
  });
  const notStored = async (detail: string, facts = {}) => ((await finish({ ...facts, scanState: "not_stored", scanDetail: detail })) ? "not_stored" as const : "skipped" as const);
  if (!conn) return notStored("Slack is no longer connected.");

  const key = slackFileKey(job.workspaceId, conn.id, att.id);
  let known: { filename?: string; mime?: string; size?: number } = {}; // from Slack; a Slack Connect event has no name
  try {
    const { bot_token: token } = JSON.parse(deps.vault.open(conn.credentialsEnc!, connectionContext(conn.workspaceId, conn.id))) as { bot_token: string };
    const file = await deps.api.filesInfo(token, att.providerFileId);
    if (file.isDeleted) throw new SlackFileError("Deleted in Slack.");
    known = { filename: file.name ? safeFilename(file.name) : att.filename, mime: file.mimetype || att.mime, size: file.size };
    if (file.isExternal) throw new SlackFileError("It is a link to another service, not a file stored in Slack.");
    if (file.mode !== "hosted" && file.mode !== "snippet") throw new SlackFileError("Slack canvases, lists and posts are not imported.");
    if (file.size > MAX_ATTACHMENT_BYTES) throw new SlackFileError("Larger than 25 MB.");
    if (!file.downloadUrl) throw new SlackFileError("Slack did not provide a download link.");
    const bytes = await deps.download(file.downloadUrl, token, { mimetype: file.mimetype, size: file.size, maxBytes: MAX_ATTACHMENT_BYTES });
    await deps.store.put(key, bytes, "application/octet-stream");
    const kept = await finish({ scanState: deps.scanner ? "pending" : "unscanned", objectKey: key, ...known, size: bytes.length });
    if (kept) return "imported";
    await deps.store.delete(key);
    return "skipped";
  } catch (err) {
    const why = refusal(err);
    if (!why && !job.finalAttempt) throw err;
    if (!why) {
      deps.log(`slack file of attachment ${att.id} could not be imported (giving up)`, err);
      await deps.store.delete(key).catch(() => undefined);
    }
    return notStored(why ?? "The file could not be downloaded from Slack.", known);
  }
}

/** Worker (`purge-files`): deletes objects whose rows are gone. Only this workspace's own files can be named. */
export async function purgeFiles(store: ObjectStore, job: { workspaceId: string; payload: Record<string, unknown> }): Promise<void> {
  const own = workspaceFilePrefixes(job.workspaceId).map((p) => `${p}/`);
  const { keys, prefix } = job.payload;
  for (const k of Array.isArray(keys) ? keys : []) if (typeof k === "string" && own.some((o) => k.startsWith(o))) await store.delete(k);
  if (typeof prefix === "string" && own.some((o) => prefix.startsWith(o) && prefix.length > o.length)) await store.deletePrefix(prefix);
}
