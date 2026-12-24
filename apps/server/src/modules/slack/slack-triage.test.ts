import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHmac, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { schema, withWorkspace } from "@tickzy/db";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../app.ts";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { createSlackApi, type SlackApi } from "../../lib/slack-api.ts";
import { createVault, localKeyWrapper, parseKeyring, type Vault } from "../../lib/vault.ts";
import { createIngestRegistry } from "../ingest/channel.ts";
import { processInboundEvent } from "../ingest/processor.ts";
import { slackEventsChannel } from "./events-channel.ts";
import { postTriageThread } from "./triage.ts";

/** T-307 (ADR-041): internal Slack triage threads, against a fake Slack. */
const CLIENT_ID = "1111.2222";
const SIGNING = "slack-signing-secret-0123456789";
const KEYS = `k1:${randomBytes(32).toString("base64")}`;
const BOT_TOKEN = ["xoxb", "1", "2", randomBytes(8).toString("hex")].join("-");
const TEAM = "T0ACME";
const APP = "A0APP";
const ORIGIN = "http://localhost:5173";

const channelInfo: Record<string, Record<string, unknown>> = {
  C0TRIAGE: { id: "C0TRIAGE", is_member: true, is_shared: false, is_ext_shared: false },
  C0CUST: { id: "C0CUST", is_member: true, is_shared: true, is_ext_shared: true },
};
const posts: Record<string, unknown>[] = [];
const USERS: Record<string, unknown> = {
  U0HANK: { id: "U0HANK", team_id: "T0CUST", profile: { email: "hank@globex.com", display_name: "Hank" } },
  U0MAYA: { id: "U0MAYA", team_id: TEAM, profile: { email: "alice@example.com", display_name: "Maya" } },
};
const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const url = new URL(req.url!, "http://x");
    const method = url.pathname.replace("/api/", "");
    const send = (j: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    if (method === "oauth.v2.access") return send({ ok: true, access_token: BOT_TOKEN, token_type: "bot", scope: "channels:read", bot_user_id: "U0TICKZY", app_id: APP, team: { id: TEAM, name: "Acme" } });
    if (req.headers.authorization !== `Bearer ${BOT_TOKEN}`) return send({ ok: false, error: "invalid_auth" });
    if (method === "conversations.list") return send({ ok: true, response_metadata: { next_cursor: "" }, channels: [
      { id: "C0CUST", name: "globex", is_member: true, is_ext_shared: true }, { id: "C0TRIAGE", name: "support-triage", is_member: true, is_private: true }] });
    if (method === "conversations.info") { const c = channelInfo[url.searchParams.get("channel") ?? ""]; return send(c ? { ok: true, channel: c } : { ok: false, error: "channel_not_found" }); }
    if (method === "chat.postMessage") { const b = JSON.parse(raw); posts.push(b); return send({ ok: true, channel: b.channel, ts: `1800000001.${String(posts.length).padStart(6, "0")}` }); }
    if (method === "users.info") { const u = USERS[url.searchParams.get("user") ?? ""]; return send(u ? { ok: true, user: u } : { ok: false, error: "user_not_found" }); }
    send({ ok: false, error: "unknown_method" });
  });
});

let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance;
let api: SlackApi; let vault: Vault;
let alice: string; let ws: string; let other: string;
let ingest: ReturnType<typeof createIngestRegistry>;
let n = 0;

async function event(ev: Record<string, unknown>) {
  const raw = JSON.stringify({ type: "event_callback", team_id: TEAM, api_app_id: APP, event_id: `Ev${++n}${Date.now()}`, authorizations: [{ team_id: TEAM }], event: ev });
  const ts = Math.floor(Date.now() / 1000);
  const sig = `v0=${createHmac("sha256", SIGNING).update(`v0:${ts}:${raw}`).digest("hex")}`;
  expect((await app.inject({ method: "POST", url: "/ingest/slack", payload: raw, headers: { "content-type": "application/json", "x-slack-request-timestamp": String(ts), "x-slack-signature": sig } })).statusCode).toBe(200);
  const pending = await t.owner.query("SELECT id, workspace_id FROM inbound_events WHERE status = 'received' ORDER BY received_at");
  for (const e of pending.rows) await processInboundEvent(t.database.db, ingest, { workspaceId: e.workspace_id, inboundEventId: e.id, finalAttempt: true }, () => undefined);
}
const ts = () => `${1700000000 + ++n}.000200`;
const triage = (issueId: string) => postTriageThread({ db: t.database.db, api, vault, appOrigin: ORIGIN }, { workspaceId: ws, issueId });
async function newIssue(text: string) {
  const m = { type: "message", channel: "C0CUST", user: "U0HANK", text, ts: ts() };
  await event(m);
  return (await t.owner.query("SELECT issue_id FROM messages WHERE external_id = $1", [`C0CUST:${m.ts}`])).rows[0].issue_id as string;
}
const threadOf = async (issueId: string) => (await t.owner.query("SELECT * FROM issue_slack_threads WHERE issue_id = $1", [issueId])).rows[0];

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  api = createSlackApi({ clientId: CLIENT_ID, clientSecret: "slack-client-secret-0123", baseUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}` });
  vault = createVault(localKeyWrapper(parseKeyring(KEYS)));
  ingest = createIngestRegistry([slackEventsChannel({ signingSecret: SIGNING, api, vault })]);
  t = await setupTestApp();
  app = await buildApp({ config: { ...testConfig, SLACK_CLIENT_ID: CLIENT_ID, SLACK_CLIENT_SECRET: "slack-client-secret-0123", TOKEN_ENCRYPTION_KEYS: KEYS }, database: t.database, email: t.email, slackApi: api, ingest });
  alice = await t.createUser("alice@example.com");
  const mk = async (slug: string, prefix: string) => (await app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: slug, slug, issue_prefix: prefix } })).json().id as string;
  ws = await mk("acme", "ACME");
  other = await mk("other", "OTH");
  const start = await app.inject({ method: "POST", url: "/v1/channels/slack/install", headers: auth(alice, ws) });
  const cookie = start.cookies.find((c) => c.name === "__Host-tz_slack")!.value;
  await app.inject({ url: `/v1/channels/slack/oauth/callback?code=x&state=${new URL(start.json().url).searchParams.get("state")}`, headers: { ...auth(alice), cookie: `__Host-tz_slack=${cookie}` } });
  await app.inject({ method: "PATCH", url: "/v1/channels/slack/channels", headers: auth(alice, ws), payload: { channels: [{ slack_channel_id: "C0CUST", enabled: true, endpoint_type: "customer" }] } });
});
afterAll(async () => { await app.close(); await t.teardown(); fake.closeAllConnections(); fake.close(); });

describe("Slack triage threads (T-307)", () => {
  let issueId = ""; let threadTs = "";

  it("without a triage channel nothing is posted", async () => {
    const id = await newIssue("No triage yet");
    expect(await triage(id)).toBe("no_triage_channel");
    expect(posts).toHaveLength(0);
  });

  it("posts one summary per new issue into the triage channel — escaped, linked, never twice (also under concurrency)", async () => {
    const cfg = await app.inject({ method: "PATCH", url: "/v1/channels/slack/channels", headers: auth(alice, ws), payload: { channels: [{ slack_channel_id: "C0TRIAGE", enabled: true, endpoint_type: "triage" }] } });
    expect(cfg.statusCode).toBe(200);
    issueId = await newIssue("Export <@U0MAYA> fails & <!channel> is down\nsecond line");
    const results = await Promise.all([triage(issueId), triage(issueId), triage(issueId)]);
    expect(results.filter((r) => r === "posted")).toHaveLength(1);
    expect(posts).toHaveLength(1);
    const text = String(posts[0]!.text);
    expect(posts[0]!.channel).toBe("C0TRIAGE");
    expect(posts[0]!.thread_ts).toBeUndefined();
    expect(text).toMatch(new RegExp(`^\\*New issue <${ORIGIN}/inbox\\?issue=ACME-\\d+\\|ACME-\\d+>\\* · from Hank · via slack`));
    expect(text).toContain("@channel is down"); // plain text: customer text can never ping the team channel
    expect(text.replace(/<http[^|>]+\|ACME-\d+>/, "")).not.toMatch(/<[!@#]/); // no live Slack tokens except our own link
    expect(text).toContain("> second line");
    const row = await threadOf(issueId);
    expect(row).toMatchObject({ state: "posted", channel_id: "C0TRIAGE" });
    threadTs = row.thread_ts;
    expect(await triage(issueId)).toBe("already");
  });

  it("leak guard: a triage channel shared after configuration gets nothing; the reason is recorded", async () => {
    channelInfo.C0TRIAGE = { ...channelInfo.C0TRIAGE, is_shared: true, pending_shared: ["T0OTHER"] };
    try {
      const id = await newIssue("Secret roadmap question");
      const before = posts.length;
      expect(await triage(id)).toBe("skipped");
      expect(posts.length).toBe(before);
      expect(await threadOf(id)).toMatchObject({ state: "skipped", detail: "The triage channel is shared outside your Slack workspace; nothing was posted." });
    } finally { channelInfo.C0TRIAGE = { id: "C0TRIAGE", is_member: true, is_shared: false, is_ext_shared: false }; }
  });

  it("a teammate's reply in the thread becomes an internal note (never delivered, status unchanged)", async () => {
    const before = (await t.owner.query("SELECT status_category FROM issues WHERE id = $1", [issueId])).rows[0].status_category;
    const reply = { type: "message", channel: "C0TRIAGE", user: "U0MAYA", text: "I think it's the *S3 creds*", ts: ts(), thread_ts: threadTs,
      blocks: [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "I think it's the " }, { type: "text", text: "S3 creds", style: { bold: true } }] }] }] };
    await event(reply);
    const note = (await t.owner.query("SELECT * FROM messages WHERE external_id = $1", [`C0TRIAGE:${reply.ts}`])).rows[0];
    expect(note).toMatchObject({ issue_id: issueId, visibility: "internal", direction: "out", author_type: "member", author_id: alice, delivery_state: null, body_text: "I think it's the *S3 creds*" });
    expect(note.body_ast).toEqual({ v: 1, blocks: [{ t: "p", c: [{ t: "text", v: "I think it's the " }, { t: "text", v: "S3 creds", m: ["b"] }] }] }); // formatting kept (T-305b-2)
    expect((await t.owner.query("SELECT status_category FROM issues WHERE id = $1", [issueId])).rows[0].status_category).toBe(before);
    const ob = await t.owner.query("SELECT payload FROM outbox WHERE type = 'message.created' AND payload->>'message_id' = $1", [note.id]);
    expect(ob.rows[0].payload).toMatchObject({ visibility: "internal", deliver: false });
    // Edits and deletes in Slack apply to the note.
    await event({ type: "message", subtype: "message_changed", channel: "C0TRIAGE", ts: ts(), message: { user: "U0MAYA", text: "It's the S3 creds (confirmed)", ts: reply.ts } });
    expect((await t.owner.query("SELECT body_text FROM messages WHERE id = $1", [note.id])).rows[0].body_text).toBe("It's the S3 creds (confirmed)");
    await event({ type: "message", subtype: "message_deleted", channel: "C0TRIAGE", ts: ts(), deleted_ts: reply.ts });
    expect((await t.owner.query("SELECT deleted_at FROM messages WHERE id = $1", [note.id])).rows[0].deleted_at).not.toBeNull();
  });

  it("ignored in a triage channel: customers (even if it became shared), top-level chatter, bots, other threads", async () => {
    const count = async () => Number((await t.owner.query("SELECT count(*)::int AS n FROM messages WHERE external_id LIKE 'C0TRIAGE:%' AND deleted_at IS NULL")).rows[0].n);
    const before = await count();
    await event({ type: "message", channel: "C0TRIAGE", user: "U0HANK", text: "I'm a customer", ts: ts(), thread_ts: threadTs });
    await event({ type: "message", channel: "C0TRIAGE", user: "U0MAYA", text: "lunch?", ts: ts() });
    await event({ type: "message", channel: "C0TRIAGE", user: "U0MAYA", text: "bot", ts: ts(), thread_ts: threadTs, bot_id: "B0" });
    await event({ type: "message", channel: "C0TRIAGE", user: "U0MAYA", text: "unrelated thread", ts: ts(), thread_ts: "1600000000.000001" });
    await event({ type: "message", subtype: "file_share", channel: "C0TRIAGE", user: "U0MAYA", text: "a file", ts: ts() });
    expect(await count()).toBe(before);
  });

  it("after a merge, notes in the merged issue's triage thread go to the issue that was kept; team replies in Slack too (ADR-055)", async () => {
    const goes = await newIssue("Same export problem");
    const kept = await newIssue("Export problem, the main one");
    expect(await triage(goes)).toBe("posted");
    const thread = (await threadOf(goes)).thread_ts as string;
    const res = await app.inject({ method: "POST", url: `/v1/issues/${kept}/merge`, headers: auth(alice, ws), payload: { issue: goes } });
    expect(res.statusCode, res.body).toBe(200);
    const note = { type: "message", channel: "C0TRIAGE", user: "U0MAYA", text: "Found the cause", ts: ts(), thread_ts: thread };
    await event(note);
    expect((await t.owner.query("SELECT issue_id, visibility FROM messages WHERE external_id = $1", [`C0TRIAGE:${note.ts}`])).rows).toEqual([{ issue_id: kept, visibility: "internal" }]);
    const root = (await t.owner.query("SELECT external_id FROM messages WHERE body_text = 'Same export problem'")).rows[0].external_id.split(":")[1];
    const answer = { type: "message", channel: "C0CUST", user: "U0MAYA", text: "Fixed now", ts: ts(), thread_ts: root };
    await event(answer);
    expect((await t.owner.query("SELECT issue_id FROM messages WHERE external_id = $1", [`C0CUST:${answer.ts}`])).rows).toEqual([{ issue_id: kept }]);
  });

  it("issue_slack_threads is tenant-isolated (RLS)", async () => {
    expect(await withWorkspace(t.database.db, { workspaceId: other }, (tx) => tx.select().from(schema.issueSlackThreads))).toEqual([]);
    expect((await withWorkspace(t.database.db, { workspaceId: ws }, (tx) => tx.select().from(schema.issueSlackThreads).where(eq(schema.issueSlackThreads.issueId, issueId))))).toHaveLength(1);
  });
});
