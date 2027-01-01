import { Readable } from "node:stream";
import { ZipFile } from "yazl";
import { sql } from "drizzle-orm";
import { withWorkspace, type Db } from "@tickzy/db";
import type { ObjectStore } from "../../lib/storage.ts";

/**
 * Export of a whole workspace (T-608, ADR-064, NFR-4): one ZIP written while it is downloaded. Nothing is stored on our
 * side, so no copy of a customer's data waits behind a link. Rows are read page by page, each page in its own short
 * RLS-scoped transaction, and only as fast as the client reads.
 */
interface ExportTable {
  table: string;
  /** Listed one by one: a column added later is exported only when somebody decides so. */
  columns: string[];
  /** Primary key (a unique order to page by). */
  key: string[];
  /** Also as a CSV, for spreadsheets. */
  csv?: boolean;
  /** Extra condition (constant SQL). */
  where?: string;
}

export const EXPORT_TABLES: ExportTable[] = [
  { table: "workspaces", key: ["id"], columns: ["id", "name", "slug", "issue_prefix", "region", "created_at", "updated_at"] },
  { table: "teams", key: ["id"], columns: ["id", "name", "assignment_strategy", "created_at", "archived_at"] },
  { table: "team_members", key: ["team_id", "membership_id"], columns: ["team_id", "membership_id", "created_at"] },
  { table: "accounts", key: ["id"], csv: true, columns: ["id", "name", "tier", "owner_membership_id", "external_ids", "custom", "created_at", "updated_at", "deleted_at"] },
  { table: "account_domains", key: ["domain"], columns: ["domain", "account_id", "created_at"] },
  { table: "contacts", key: ["id"], csv: true, columns: ["id", "account_id", "account_source", "name", "role_in_account", "custom", "created_at", "updated_at", "deleted_at"] },
  { table: "contact_identities", key: ["id"], columns: ["id", "contact_id", "kind", "external_key", "created_at"] },
  { table: "statuses", key: ["id"], columns: ["id", "category", "name", "position", "is_default", "created_at", "archived_at"] },
  { table: "labels", key: ["id"], columns: ["id", "name", "color", "description", "parent_id", "ai_enabled", "created_at", "archived_at"] },
  { table: "custom_field_defs", key: ["id"], columns: ["id", "entity", "key", "label", "type", "options", "required", "position", "created_at", "archived_at"] },
  { table: "conversations", key: ["id"], columns: ["id", "channel_kind", "endpoint_id", "external_thread_key", "last_message_at", "created_at"] },
  { table: "issues", key: ["id"], csv: true, columns: ["id", "number", "title", "status_category", "status_id", "priority", "assignee_membership_id", "team_id", "account_id", "requester_contact_id", "channel_kind", "product_area", "custom", "first_response_at", "resolved_at", "closed_at", "last_customer_message_at", "last_team_message_at", "created_at", "updated_at", "sla_policy_id", "merged_into_issue_id"] },
  { table: "issue_labels", key: ["issue_id", "label_id"], columns: ["issue_id", "label_id", "created_at"] },
  { table: "messages", key: ["id"], csv: true, columns: ["id", "conversation_id", "issue_id", "direction", "visibility", "author_type", "author_id", "body_text", "body_ast", "source", "external_id", "delivery_state", "created_at", "edited_at", "deleted_at", "meta"] },
  { table: "attachments", key: ["id"], columns: ["id", "message_id", "position", "filename", "mime", "detected_type", "size", "inline", "sha256", "scan_state", "created_at"] },
  { table: "issue_events", key: ["id"], columns: ["id", "issue_id", "type", "actor_type", "actor_id", "data", "created_at"] },
  { table: "business_schedules", key: ["id"], columns: ["id", "name", "definition", "archived_at", "created_at", "updated_at"] },
  { table: "sla_policies", key: ["id"], columns: ["id", "name", "position", "enabled", "conditions", "targets", "pause_resolution_in", "warn_percent", "archived_at", "created_at", "updated_at"] },
  { table: "sla_targets", key: ["id"], columns: ["id", "issue_id", "policy_id", "metric", "state", "target_ms", "started_at", "consumed_ms", "due_at", "warned_at", "finished_at", "created_at", "updated_at"] },
  { table: "saved_views", key: ["id"], where: "shared", columns: ["id", "name", "base", "filters", "sort", "position"] },
  { table: "channel_connections", key: ["id"], columns: ["id", "kind", "external_tenant_id", "status", "created_at", "revoked_at", "erased_at"] },
  { table: "channel_endpoints", key: ["id"], columns: ["id", "connection_id", "kind", "external_id", "name", "endpoint_type", "default_account_id", "ingestion_mode", "status", "created_at"] },
  { table: "sending_domains", key: ["id"], columns: ["id", "domain", "from_local_part", "dkim_verified", "return_path_verified", "verified_at", "created_at"] },
  { table: "ai_settings", key: ["workspace_id"], columns: ["workspace_id", "enabled", "triage_enabled", "summary_enabled", "draft_enabled", "monthly_cap_cents", "updated_at"] },
  { table: "ai_actions", key: ["id"], columns: ["id", "issue_id", "route", "requested_by", "provider", "model", "status", "error_code", "input_tokens", "output_tokens", "result", "created_at"] },
  { table: "knowledge_sources", key: ["id"], columns: ["id", "kind", "name", "url", "visibility", "status", "last_synced_at", "created_at"] },
  { table: "knowledge_documents", key: ["id"], columns: ["id", "source_id", "url", "title", "characters", "fetched_at", "changed_at"] },
  { table: "audit_log", key: ["id"], columns: ["id", "actor_type", "actor_id", "action", "target_type", "target_id", "metadata", "created_at"] },
];

/** Every other table with a workspace_id, and why it is not in the export (a test fails for a table in neither list). */
export const NOT_EXPORTED: Record<string, string> = {
  memberships: "exported as data/members.json, with names and emails",
  invitations: "contains token hashes; short-lived",
  api_tokens: "credentials",
  workspace_counters: "internal counter",
  outbox: "internal queue, ids only",
  inbound_events: "raw provider payloads, kept 30 days for processing (docs/architecture/database.md §4)",
  issue_slack_threads: "delivery bookkeeping",
  issue_slack_notices: "delivery bookkeeping",
  widget_visitors: "session tokens; the people are in contacts",
  widget_conversation_state: "delivery bookkeeping",
  notifications: "personal to each member",
  notification_preferences: "personal to each member",
  member_slack_accounts: "credentials, personal to each member",
  metrics_daily: "computed from the issues",
  metrics_dirty: "internal queue",
  ai_usage_daily: "computed from ai_actions",
  knowledge_chunks: "the text of public web pages, listed in knowledge_documents",
  erasure_log: "the operator's record of erasures; ids only",
};

const PAGE = 500;
type Row = Record<string, unknown>;
type Scope = { workspaceId: string };

async function* rows(db: Db, scope: Scope, t: ExportTable): AsyncGenerator<Row> {
  const id = (c: string) => sql.identifier(c);
  const key = sql.join(t.key.map(id), sql`, `);
  const cols = sql.join([...new Set([...t.columns, ...t.key])].map(id), sql`, `);
  let after: unknown[] | null = null;
  for (;;) {
    const from: unknown[] | null = after;
    const page: Row[] = await withWorkspace(db, scope, async (tx) => (await tx.execute(sql`SELECT to_json(x) AS r FROM (SELECT ${cols} FROM ${id(t.table)}
      WHERE ${t.where ? sql.raw(t.where) : sql`true`} ${from ? sql`AND (${key}) > (${sql.join(from.map((v) => sql`${v}`), sql`, `)})` : sql``}
      ORDER BY ${key} LIMIT ${PAGE}) x`)).rows.map((r) => r.r as Row)); // to_json: dates as ISO 8601
    yield* page;
    if (page.length < PAGE) return;
    after = t.key.map((k) => page.at(-1)![k]);
  }
}

async function* members(db: Db, scope: Scope): AsyncGenerator<Row> {
  yield* await withWorkspace(db, scope, async (tx) => (await tx.execute(sql`SELECT to_json(x) AS r FROM (SELECT m.id, m.user_id, u.name, u.email, m.role, m.status, m.created_at
    FROM memberships m JOIN users u ON u.id = m.user_id ORDER BY m.id) x`)).rows.map((r) => r.r as Row));
}

/** A JSON array, one row per line. */
async function* asJson(source: AsyncGenerator<Row>): AsyncGenerator<string> {
  yield "[";
  let first = true;
  for await (const row of source) {
    yield `${first ? "\n" : ",\n"}${JSON.stringify(row)}`;
    first = false;
  }
  yield "\n]\n";
}

/** One CSV cell. Text a spreadsheet would run as a formula (customers write these) is neutralised with an apostrophe. */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = value instanceof Date ? value.toISOString() : typeof value === "object" ? JSON.stringify(value) : String(value);
  const safe = typeof value === "string" && /^[\t\r\n ]*[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}
async function* asCsv(source: AsyncGenerator<Row>, columns: string[]): AsyncGenerator<string> {
  yield `\uFEFF${columns.join(",")}\r\n`;
  for await (const row of source) yield `${columns.map((c) => csvCell(row[c])).join(",")}\r\n`;
}

const README = (name: string, files: boolean) => `Export of the Tickzy workspace "${name}", ${new Date().toISOString()}

data/*.json   Everything, one file per kind of record; each is a JSON array. Records refer to each other by id.
csv/*.csv     Accounts, contacts, issues and messages again, for spreadsheets (UTF-8).
files/        ${files ? "Attachments that passed the virus scan: files/<message id>/<position>-<name>." : "Not included: this server stores no files."}

Messages with "visibility": "internal" are your team's internal notes. Do not send them to customers.
Not included: passwords and access tokens, and raw provider data that is only kept for processing.
This file contains personal data. Store it safely and delete it when you no longer need it.
`;

/** A name that is safe in a ZIP on every system: no path, no control characters, no reserved characters. */
export const zipName = (name: string): string => [...name].map((ch) => (ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f || '/\\:*?"<>|'.includes(ch) ? "_" : ch)).join("").replace(/^\.+/, "_").slice(0, 150) || "file";

export interface WorkspaceExportOptions { workspaceId: string; name: string; files: ObjectStore | null; allowUnscanned: boolean; onError: (err: unknown) => void }

/** The ZIP as a stream. On an error the stream breaks off, so the download fails instead of looking complete. */
export function exportWorkspace(db: Db, o: WorkspaceExportOptions): Readable {
  const scope = { workspaceId: o.workspaceId };
  const zip = new ZipFile();
  // yazl pipes its output: an entry's error must end it, and a client that leaves must stop the work.
  const out = zip.outputStream as Readable;
  let open: Readable | null = null;
  const fail = (err: unknown) => { o.onError(err); out.destroy(err instanceof Error ? err : new Error(String(err))); };
  out.on("close", () => { open?.destroy(); });
  const add = (name: string, chunks: () => AsyncIterable<string | Buffer>) => {
    zip.addReadStreamLazy(name, { mtime: new Date() }, (cb) => {
      if (out.destroyed) return;
      const stream = Readable.from(chunks(), { objectMode: false });
      open = stream;
      stream.on("error", fail);
      cb(null, stream);
    });
  };
  zip.on("error", fail);
  zip.addBuffer(Buffer.from(README(o.name, o.files !== null)), "README.txt");
  add("data/members.json", () => asJson(members(db, scope)));
  for (const t of EXPORT_TABLES) add(`data/${t.table}.json`, () => asJson(rows(db, scope, t)));
  for (const t of EXPORT_TABLES.filter((x) => x.csv)) add(`csv/${t.table}.csv`, () => asCsv(rows(db, scope, t), t.columns));

  // Files are added one after the other, each when the one before is written, so memory holds one file at a time.
  const store = o.files;
  void (async () => {
    if (store) {
      const states = o.allowUnscanned ? ["clean", "unscanned"] : ["clean"];
      for await (const a of rows(db, scope, { table: "attachments", key: ["id"], columns: ["message_id", "position", "filename", "object_key", "scan_state"] })) {
        if (out.destroyed) return;
        if (!a.object_key || !states.includes(String(a.scan_state))) continue;
        await new Promise<void>((resolve, reject) => {
          out.once("close", resolve);
          zip.addReadStreamLazy(`files/${String(a.message_id)}/${Number(a.position)}-${zipName(String(a.filename))}`, { mtime: new Date(), compress: false }, (cb) => {
            store.get(String(a.object_key)).then((bytes) => {
              const stream = Readable.from([bytes ?? Buffer.alloc(0)], { objectMode: false });
              stream.on("end", () => { out.off("close", resolve); resolve(); });
              stream.on("error", reject);
              cb(null, stream);
            }, reject);
          });
        });
      }
    }
    zip.end();
  })().catch(fail);
  return out;
}
