import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { withWorkspace, schema } from "@tickzy/db";
import { buildApp } from "../../app.ts";
import { loadConfig } from "../../config.ts";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { createSlackApi, type SlackApi } from "../../lib/slack-api.ts";
import { createSlackFileDownloader, SlackFileError } from "../../lib/slack-files.ts";
import { createFsStore, slackFileKey, type ObjectStore } from "../../lib/storage.ts";
import type { Scanner } from "../../lib/scanner.ts";
import { createVault, localKeyWrapper, parseKeyring, type Vault } from "../../lib/vault.ts";
import { createIngestRegistry } from "../ingest/channel.ts";
import { processInboundEvent } from "../ingest/processor.ts";
import { scanAttachment } from "../attachments/scan.ts";
import { slackEventsChannel } from "./events-channel.ts";
import { importSlackFile, purgeSlackFiles, trimFiles } from "./files.ts";

/** T-305b-2b (ADR-036 amendment): Slack files → object storage through the SSRF guard, scanned, deleted with their message. */
const SIGNING = "slack-signing-secret-0123456789";
const KEYS = `k1:${randomBytes(32).toString("base64")}`;
const BOT_TOKEN = ["xoxb", "1", "2", randomBytes(8).toString("hex")].join("-");
const TEAM = "T0ACME";
const APP = "A0APP";
const FILES = "http://files.tickzy.test";
const USERS: Record<string, unknown> = {
  U0HANK: { id: "U0HANK", team_id: "T0CUST", profile: { email: "hank@globex.com", display_name: "Hank" } },
  U0MAYA: { id: "U0MAYA", team_id: TEAM, profile: { email: "alice@example.com", display_name: "Maya" } },
};
type Reply = { status?: number; type?: string; body?: string | Buffer; location?: string };
let info: Record<string, unknown> = {};       // files.info overrides for the next import
let infoError: string | null = null;
let served: Reply = {};
let hits: { url: string; auth: string | undefined }[] = [];
let onDownload: (() => Promise<void>) | null = null;
let base = "";
const fake = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => void (async () => {
    const url = new URL(req.url!, "http://x");
    if (url.pathname.startsWith("/files-pri/")) {
      hits.push({ url: url.pathname, auth: req.headers.authorization });
      await onDownload?.();
      res.writeHead(served.status ?? 200, { "content-type": served.type ?? "text/csv", ...(served.location ? { location: served.location } : {}) });
      return res.end(served.body ?? "a,b\n1,2\n");
    }
    const method = url.pathname.replace("/api/", "");
    const send = (j: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    if (method === "oauth.v2.access") return send({ ok: true, access_token: BOT_TOKEN, token_type: "bot", scope: "files:read", bot_user_id: "U0TICKZY", app_id: APP, team: { id: TEAM, name: "Acme" } });
    if (method === "conversations.list") return send({ ok: true, channels: [{ id: "C0CUST", name: "globex", is_member: true, is_ext_shared: true }, { id: "C0EMO", name: "emoji", is_member: true, is_ext_shared: true }], response_metadata: { next_cursor: "" } });
    if (method === "users.info") return send({ ok: true, user: USERS[url.searchParams.get("user") ?? ""] });
    if (method === "files.info") {
      if (infoError === "ratelimited") { res.writeHead(429, { "retry-after": "1" }); return res.end(); }
      if (infoError) return send({ ok: false, error: infoError });
      const id = url.searchParams.get("file");
      return send({ ok: true, file: { id, name: "export.csv", mimetype: "text/csv", size: 8, mode: "hosted", is_external: false, url_private_download: `${base}/files-pri/${TEAM}-${id}/download/export.csv`, ...info } });
    }
    send({ ok: true });
  })());
});

let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance;
let api: SlackApi; let vault: Vault; let store: ObjectStore; let dir = "";
let alice = ""; let ws = ""; let other = "";
let ingest: ReturnType<typeof createIngestRegistry>;
let n = 0;
const nowMs = Date.now();
const cleanScanner: Scanner = { kind: "clamav", scan: async () => ({ clean: true }) };

async function deliver(event: Record<string, unknown>) {
  const raw = JSON.stringify({ type: "event_callback", team_id: TEAM, api_app_id: APP, event_id: `Ev${++n}${Date.now()}`, authorizations: [{ team_id: TEAM }], event });
  const ts = Math.floor(nowMs / 1000);
  const sig = `v0=${createHmac("sha256", SIGNING).update(`v0:${ts}:${raw}`).digest("hex")}`;
  const res = await app.inject({ method: "POST", url: "/ingest/slack", payload: raw, headers: { "content-type": "application/json", "x-slack-request-timestamp": String(ts), "x-slack-signature": sig } });
  expect(res.statusCode).toBe(200);
  for (const ev of await q("SELECT id, workspace_id FROM inbound_events WHERE status = 'received' ORDER BY received_at"))
    await processInboundEvent(t.database.db, ingest, { workspaceId: ev.workspace_id, inboundEventId: ev.id, finalAttempt: true }, (m, e) => { throw e ?? new Error(m); });
}
const q = async (text: string, params: unknown[] = []) => (await t.owner.query(text, params)).rows;
const nextTs = () => `${1700000000 + ++n}.000100`;
const nextFile = () => `F0FILE${++n}`;
const share = (files: unknown[], extra: Record<string, unknown> = {}) => ({ type: "message", subtype: "file_share", channel: "C0CUST", user: "U0HANK", text: "see the export", ts: nextTs(), files, ...extra });
const filesOf = (ts: string, channel = "C0CUST") => q("SELECT a.* FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.external_id = $1 ORDER BY a.position", [`${channel}:${ts}`]);
/** Runs the queued import of one attachment exactly as the consumer does. */
async function runImport(attachmentId: string, opts: { final?: boolean; scanner?: boolean; workspaceId?: string } = {}) {
  const [job] = await q("SELECT payload FROM outbox WHERE type = 'attachment.import_requested' AND payload->>'attachment_id' = $1", [attachmentId]);
  return importSlackFile({ db: t.database.db, api, vault, download: createSlackFileDownloader({ origin: base }), store, scanner: opts.scanner ?? true, log: () => undefined },
    { workspaceId: opts.workspaceId ?? ws, attachmentId, connectionId: job.payload.connection_id, finalAttempt: opts.final ?? false });
}
/** Shares one file and returns its attachment row. */
async function shared(extra: Record<string, unknown> = {}) {
  const e = share([{ id: nextFile(), file_access: "check_file_info" }], extra);
  await deliver(e);
  return { ts: e.ts, att: (await filesOf(e.ts))[0] };
}
const row = async (id: string) => (await q("SELECT * FROM attachments WHERE id = $1", [id]))[0];
async function purge() {
  for (const o of await q("SELECT workspace_id, payload FROM outbox WHERE type = 'attachment.purge_requested' ORDER BY id")) await purgeSlackFiles(store, { workspaceId: o.workspace_id, payload: o.payload });
}

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  dir = await mkdtemp(path.join(tmpdir(), "tz-slack-files-"));
  store = createFsStore(dir);
  api = createSlackApi({ clientId: "1111.2222", clientSecret: "slack-client-secret-0123", baseUrl: base });
  vault = createVault(localKeyWrapper(parseKeyring(KEYS)));
  ingest = createIngestRegistry([slackEventsChannel({ signingSecret: SIGNING, api, vault, now: () => nowMs, storage: true })]);
  t = await setupTestApp();
  app = await buildApp({ config: { ...testConfig, SLACK_CLIENT_ID: "1111.2222", SLACK_CLIENT_SECRET: "slack-client-secret-0123", TOKEN_ENCRYPTION_KEYS: KEYS, FILES_ORIGIN: FILES, FILES_SIGNING_SECRET: "test-file-link-secret-0123456789abcdef" },
    database: t.database, email: t.email, slackApi: api, ingest, files: store, now: () => nowMs });
  alice = await t.createUser("alice@example.com");
  const mk = async (slug: string, prefix: string) => (await app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: slug, slug, issue_prefix: prefix } })).json().id as string;
  ws = await mk("acme", "ACME");
  other = await mk("other", "OTH");
  const start = await app.inject({ method: "POST", url: "/v1/channels/slack/install", headers: auth(alice, ws) });
  expect(new URL(start.json().url).searchParams.get("scope")!.split(",")).toContain("files:read");
  const cookie = start.cookies.find((c) => c.name === "__Host-tz_slack")!.value;
  await app.inject({ url: `/v1/channels/slack/oauth/callback?code=x&state=${new URL(start.json().url).searchParams.get("state")}`, headers: { ...auth(alice), cookie: `__Host-tz_slack=${cookie}` } });
  const cfg = await app.inject({ method: "PATCH", url: "/v1/channels/slack/channels", headers: auth(alice, ws), payload: { channels: [
    { slack_channel_id: "C0CUST", enabled: true, endpoint_type: "customer" }, { slack_channel_id: "C0EMO", enabled: true, endpoint_type: "customer", ingestion_mode: "emoji" }] } });
  expect(cfg.statusCode).toBe(200);
});
afterAll(async () => { await app.close(); await t.teardown(); fake.closeAllConnections(); fake.close(); await rm(dir, { recursive: true, force: true }); });
beforeEach(() => { info = {}; infoError = null; served = {}; hits = []; onDownload = null; });

describe("Slack files: intake", () => {
  it("keeps ids and display facts only — never a URL", () => {
    expect(trimFiles([{ id: "F0A1", name: "a.csv", mimetype: "text/csv", size: 5, url_private: "https://files.slack.com/x", permalink: "https://x" }, { id: "../x", name: 3 }, null, { id: "F0B2", mode: "tombstone" }]))
      .toEqual([{ id: "F0A1", name: "a.csv", mimetype: "text/csv", size: 5 }, { mimetype: "", size: 0 }, { mimetype: "", size: 0 }, { id: "F0B2", mimetype: "", size: 0, deleted: true }]);
    expect(trimFiles(Array.from({ length: 30 }, () => ({ id: "F0A1" })))).toHaveLength(20);
    expect([trimFiles(undefined), trimFiles([])]).toEqual([undefined, undefined]);
  });

  it("records each file with its message; only importable ones are queued; a file-only message gets readable text", async () => {
    const e = share([{ id: nextFile(), name: "../../a.csv", size: 8, mimetype: "text/csv" }, { id: nextFile(), name: "huge.iso", size: 26 * 1024 * 1024 }, { name: "no-id" }, { id: nextFile(), mode: "tombstone" }], { text: "" });
    await deliver(e);
    const files = await filesOf(e.ts);
    expect(files.map((f) => [f.filename, f.scan_state, f.scan_detail])).toEqual([
      ["a.csv", "importing", null], ["huge.iso", "not_stored", "Larger than 25 MB."], ["no-id", "not_stored", "Slack did not identify the file."], ["file", "not_stored", "Deleted in Slack."]]);
    expect(await q("SELECT 1 FROM outbox WHERE type = 'attachment.import_requested' AND payload->>'message_id' = $1", [files[0].message_id])).toHaveLength(1);
    const { ts } = await shared({ text: "" });
    expect((await q("SELECT body_text, meta FROM messages WHERE external_id = $1", [`C0CUST:${ts}`]))[0]).toEqual({ body_text: "Shared a file", meta: { slack_user_name: "Hank", slack_thread_ts: ts } });
  });

  it("a teammate's reply keeps its files; a reaction ingests a message that had a file", async () => {
    const { ts } = await shared();
    const reply = share([{ id: nextFile(), name: "fix.txt" }], { user: "U0MAYA", thread_ts: ts });
    await deliver(reply);
    expect((await filesOf(reply.ts)).map((f) => f.scan_state)).toEqual(["importing"]);
    const e = share([{ id: nextFile(), name: "log.txt" }], { channel: "C0EMO" });
    await deliver(e);
    expect(await filesOf(e.ts, "C0EMO")).toHaveLength(0);
    await deliver({ type: "reaction_added", user: "U0MAYA", reaction: "ticket", item: { type: "message", channel: "C0EMO", ts: e.ts } });
    expect((await filesOf(e.ts, "C0EMO")).map((f) => f.filename)).toEqual(["log.txt"]);
  });

  it("without object storage nothing is queued and the reason is shown", async () => {
    const saved = ingest;
    ingest = createIngestRegistry([slackEventsChannel({ signingSecret: SIGNING, api, vault, now: () => nowMs })]);
    const { att } = await shared();
    ingest = saved;
    expect([att.scan_state, att.scan_detail]).toEqual(["not_stored", "File storage is not configured."]);
  });
});

describe("Slack files: import", () => {
  it("downloads with the bot token, then the normal scan makes it downloadable from the files origin", async () => {
    const { att } = await shared();
    expect(await runImport(att.id)).toBe("imported");
    expect(hits).toEqual([{ url: `/files-pri/${TEAM}-${att.provider_file_id}/download/export.csv`, auth: `Bearer ${BOT_TOKEN}` }]);
    const r = await row(att.id);
    expect([r.scan_state, r.filename, r.mime, Number(r.size)]).toEqual(["pending", "export.csv", "text/csv", 8]);
    expect((await store.get(r.object_key))!.toString()).toBe("a,b\n1,2\n");
    expect(await q("SELECT type FROM outbox WHERE payload->>'attachment_id' = $1 ORDER BY id", [att.id])).toEqual([{ type: "attachment.import_requested" }, { type: "attachment.imported" }, { type: "attachment.received" }]);
    const timeline = async () => {
      const [m] = await q("SELECT issue_id FROM messages WHERE id = $1", [att.message_id]);
      const res = await app.inject({ url: `/v1/issues/${m.issue_id}/timeline`, headers: auth(alice, ws) });
      expect(res.statusCode).toBe(200);
      return res.json().data.find((d: { id: string }) => d.id === att.message_id).message.attachments[0];
    };
    expect(await timeline()).toMatchObject({ state: "pending", download_url: null });
    expect(await scanAttachment(t.database.db, store, cleanScanner, { workspaceId: ws, attachmentId: att.id, finalAttempt: true }, () => undefined)).toBe("clean");
    expect((await timeline()).download_url).toMatch(new RegExp(`^${FILES}/files/f\\?t=`));
    // A redelivered job does nothing.
    expect(await runImport(att.id)).toBe("skipped");
    expect(hits).toHaveLength(1);
  });

  it("without a scanner (development) the file says so and is not queued for a scan", async () => {
    const { att } = await shared();
    expect(await runImport(att.id, { scanner: false })).toBe("imported");
    expect((await row(att.id)).scan_state).toBe("unscanned");
    expect(await q("SELECT 1 FROM outbox WHERE type = 'attachment.received' AND payload->>'attachment_id' = $1", [att.id])).toHaveLength(0);
  });

  it("the token never goes anywhere but Slack's file host", async () => {
    let leaked = 0;
    const evil = http.createServer((_req, res) => { leaked++; res.end("x"); });
    await new Promise<void>((r) => evil.listen(0, "127.0.0.1", () => r()));
    const at = `http://127.0.0.1:${(evil.address() as AddressInfo).port}/files-pri/x`;
    for (const over of [{ url_private_download: at }, { is_external: true, url_private_download: at }, { mode: "external", url_private_download: at }]) {
      info = over;
      const { att } = await shared();
      expect(await runImport(att.id)).toBe("not_stored");
    }
    info = {};
    served = { status: 302, location: at };
    const { att } = await shared();
    expect(await runImport(att.id)).toBe("not_stored");
    expect((await row(att.id)).scan_detail).toBe("Slack did not allow Tickzy to download the file.");
    evil.close();
    expect(leaked).toBe(0);
    // The real origin: exact match only (lookalikes, http, ports, other Slack hosts), and never an internal address.
    const real = createSlackFileDownloader({ deps: { resolve: async () => [{ address: "10.0.0.5", family: 4 }] } });
    const want = { mimetype: "", size: 1, maxBytes: 100 };
    for (const u of ["https://files.slack.com.evil.example/x", "http://files.slack.com/x", "https://files.slack.com:8443/x", "https://slack.com/x", "https://files.slack.com@evil.example/x", "nope"]) {
      await expect(real(u, "tok", want)).rejects.toBeInstanceOf(SlackFileError);
    }
    await expect(real("https://files.slack.com/x", "tok", want)).rejects.toMatchObject({ reason: "blocked_address" });
  });

  it.each<[string, { info?: Record<string, unknown>; error?: string; served?: Reply }, string]>([
    ["missing scope", { error: "missing_scope" }, "Tickzy may not read files in this Slack workspace. An admin must disconnect and connect Slack again."],
    ["deleted", { error: "file_deleted" }, "Deleted in Slack."],
    ["tombstone", { info: { mode: "tombstone" } }, "Deleted in Slack."],
    ["link to another service", { info: { is_external: true } }, "It is a link to another service, not a file stored in Slack."],
    ["canvas", { info: { mode: "quip" } }, "Slack canvases, lists and posts are not imported."],
    ["declared too large", { info: { size: 26 * 1024 * 1024 } }, "Larger than 25 MB."],
    ["really too large", { served: { body: Buffer.alloc(25 * 1024 * 1024 + 1) } }, "Larger than 25 MB."],
    ["login page instead of the file", { served: { type: "text/html; charset=utf-8", body: "<html>Sign in</html>" } }, "Slack did not allow Tickzy to download the file."],
    ["login page for an HTML file", { info: { mimetype: "text/html", size: 999 }, served: { type: "text/html", body: "<html>Sign in</html>" } }, "Slack did not allow Tickzy to download the file."],
    ["gone", { served: { status: 404 } }, "The file no longer exists in Slack."],
    ["empty", { served: { body: "" } }, "The file was empty."],
  ])("permanent refusal, first attempt: %s", async (_name, setup, detail) => {
    const { att } = await shared();
    info = setup.info ?? {}; infoError = setup.error ?? null; served = setup.served ?? {};
    expect(await runImport(att.id)).toBe("not_stored");
    const r = await row(att.id);
    expect([r.scan_state, r.scan_detail, r.object_key]).toEqual(["not_stored", detail, null]);
    // Agents see which file it was, once Slack said so (the Slack Connect event had no name).
    expect(r.filename).toBe(setup.error || detail === "Deleted in Slack." ? "file" : "export.csv");
    expect(await store.get(slackFileKey(ws, (await q("SELECT id FROM channel_connections"))[0].id, att.id))).toBeNull();
  });

  it("an HTML file of the right size is imported", async () => {
    const { att } = await shared();
    info = { mimetype: "text/html", size: 9 }; served = { type: "text/html", body: "<p>hi</p>" };
    expect(await runImport(att.id)).toBe("imported");
  });

  it("rate limits and outages retry; the last attempt says it failed", async () => {
    const { att } = await shared();
    infoError = "ratelimited";
    await expect(runImport(att.id)).rejects.toThrow("ratelimited");
    infoError = null; served = { status: 503 };
    await expect(runImport(att.id)).rejects.toThrow("HTTP 503");
    expect((await row(att.id)).scan_state).toBe("importing");
    expect(await runImport(att.id, { final: true })).toBe("not_stored");
    expect((await row(att.id)).scan_detail).toBe("The file could not be downloaded from Slack.");
  });

  it("another workspace cannot import, read or delete the file", async () => {
    const { att } = await shared();
    expect(await runImport(att.id, { workspaceId: other })).toBe("skipped");
    expect(hits).toHaveLength(0);
    const seen = await withWorkspace(t.database.db, { workspaceId: other }, async (tx) => [await tx.select().from(schema.attachments), await tx.delete(schema.attachments).returning()]);
    expect(seen).toEqual([[], []]);
    expect((await row(att.id)).scan_state).toBe("importing");
    await runImport(att.id);
    const key = (await row(att.id)).object_key;
    await purgeSlackFiles(store, { workspaceId: other, payload: { keys: [key], prefix: key.split("/").slice(0, 3).join("/") } });
    await purgeSlackFiles(store, { workspaceId: ws, payload: { prefix: `slack/${ws.toLowerCase()}/`, keys: ["inbound/x"] } });
    expect(await store.get(key)).not.toBeNull();
  });
});

describe("Slack files: deletion", () => {
  it("deleting the message in Slack removes its files, also when the import is still running", async () => {
    const a = await shared();
    await runImport(a.att.id);
    const key = (await row(a.att.id)).object_key;
    await deliver({ type: "message", subtype: "message_deleted", channel: "C0CUST", deleted_ts: a.ts, ts: nextTs() });
    expect(await row(a.att.id)).toBeUndefined();
    await purge();
    expect(await store.get(key)).toBeNull();

    const b = await shared();
    onDownload = () => deliver({ type: "message", subtype: "message_deleted", channel: "C0CUST", deleted_ts: b.ts, ts: nextTs() });
    expect(await runImport(b.att.id)).toBe("skipped");
    expect(await store.get(key.replace(a.att.id.toLowerCase(), b.att.id.toLowerCase()))).toBeNull();
  });

  it("deleting only the file in Slack erases our copy; other edits keep it", async () => {
    const { ts, att } = await shared();
    await runImport(att.id);
    const key = (await row(att.id)).object_key;
    const edit = (text: string, files: unknown[]) => deliver({ type: "message", subtype: "message_changed", channel: "C0CUST", ts: nextTs(), message: { type: "message", user: "U0HANK", text, ts, files } });
    await edit("see the new export", [{ id: att.provider_file_id }]);
    expect((await row(att.id)).object_key).toBe(key);
    await edit("", [{ id: att.provider_file_id, mode: "tombstone" }]);
    const r = await row(att.id);
    expect([r.scan_state, r.scan_detail, r.object_key]).toEqual(["not_stored", "Deleted in Slack.", null]);
    await purge();
    expect(await store.get(key)).toBeNull();

    // The same while the download is running: the deletion wins.
    const b = await shared();
    onDownload = () => deliver({ type: "message", subtype: "message_changed", channel: "C0CUST", ts: nextTs(), message: { type: "message", user: "U0HANK", text: "x", ts: b.ts, files: [{ id: b.att.provider_file_id, mode: "tombstone" }] } });
    expect(await runImport(b.att.id)).toBe("skipped");
    expect((await row(b.att.id)).scan_detail).toBe("Deleted in Slack.");
    expect(await store.get(key.replace(att.id.toLowerCase(), b.att.id.toLowerCase()))).toBeNull();
  });

  it("erasing a disconnected Slack workspace removes every file; a late import cannot bring one back", async () => {
    const a = await shared(); const late = await shared();
    await runImport(a.att.id);
    const key = (await row(a.att.id)).object_key;
    const [conn] = await q("SELECT id FROM channel_connections");
    onDownload = async () => {
      expect((await app.inject({ method: "DELETE", url: "/v1/channels/slack", headers: auth(alice, ws) })).statusCode).toBe(204);
      const res = await app.inject({ method: "POST", url: "/v1/channels/slack/erase", headers: auth(alice, ws), payload: { connection_id: conn.id } });
      expect(res.statusCode).toBeLessThan(300);
      await purge();
    };
    expect(await runImport(late.att.id)).toBe("skipped");
    expect(await q("SELECT 1 FROM attachments")).toHaveLength(0);
    expect(await store.get(key)).toBeNull();
    expect(await store.get(key.replace(a.att.id.toLowerCase(), late.att.id.toLowerCase()))).toBeNull();
  });
});

it("production only ever downloads from files.slack.com", () => {
  const issues = (origin: string) => { try { loadConfig({ NODE_ENV: "production", DATABASE_URL: "postgres://db.internal/tickzy", SLACK_FILES_ORIGIN: origin } as NodeJS.ProcessEnv); return ""; } catch (e) { return String((e as Error).message); } };
  expect(issues("https://evil.example")).toContain("SLACK_FILES_ORIGIN must be");
  expect(issues("https://files.slack.com")).not.toContain("SLACK_FILES_ORIGIN");
});
