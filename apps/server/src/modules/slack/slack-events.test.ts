import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHmac, randomBytes } from "node:crypto";
import { newId } from "@tickzy/shared";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../app.ts";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { createSlackApi } from "../../lib/slack-api.ts";
import { createVault, localKeyWrapper, parseKeyring } from "../../lib/vault.ts";
import { createIngestRegistry } from "../ingest/channel.ts";
import { processInboundEvent } from "../ingest/processor.ts";
import { slackEventsChannel } from "./events-channel.ts";
import { slackDeliveryAdapter } from "./delivery-adapter.ts";
import { createDeliveryRegistry } from "../messages/delivery.ts";
import { deliverPendingMessage } from "../messages/service.ts";
import { QUEUE_RETRY_LIMIT } from "../../jobs/queue.ts";

/** T-305a (ADR-039): Slack events → issues, against a fake Slack Web API and signed event deliveries. */
const CLIENT_ID = "1111.2222";
const CLIENT_SECRET = "slack-client-secret-0123";
const SIGNING = "slack-signing-secret-0123456789";
const KEYS = `k1:${randomBytes(32).toString("base64")}`;
const BOT_TOKEN = ["xoxb", "1", "2", randomBytes(8).toString("hex")].join("-");
const TEAM = "T0ACME";
const APP = "A0APP";

let usersInfoMode: "normal" | "ratelimited" = "normal";
let usersInfoCalls = 0;
let postMode: "ok" | "not_in_channel" | "ratelimited" = "ok";
const posts: Record<string, unknown>[] = [];
const USERS: Record<string, unknown> = {
  U0HANK: { id: "U0HANK", team_id: "T0CUST", profile: { email: "Hank@Globex.com", display_name: "Hank" } },
  U0LISA: { id: "U0LISA", team_id: "T0CUST", profile: { email: "lisa@globex.com", real_name: "Lisa Ray" } },
  U0MAYA: { id: "U0MAYA", team_id: TEAM, profile: { email: "alice@example.com", display_name: "Maya" } },
  U0SAM: { id: "U0SAM", team_id: TEAM, profile: { email: "sam@acme-internal.io", display_name: "Sam" } },
  U0BOT: { id: "U0BOT", team_id: TEAM, is_bot: true, profile: { display_name: "Some bot" } },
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
    if (method === "conversations.list") return send({ ok: true, channels: [
      { id: "C0CUST", name: "globex-support", is_member: true, is_ext_shared: true }, { id: "C0INT", name: "team", is_member: true, is_private: true },
      { id: "C0OTHER", name: "random", is_member: true }], response_metadata: { next_cursor: "" } });
    if (method === "chat.postMessage") {
      const body = JSON.parse(raw);
      posts.push({ ...body, contentType: req.headers["content-type"] });
      if (postMode === "ratelimited") { res.writeHead(429, { "retry-after": "1" }); return res.end(); }
      if (postMode === "not_in_channel") return send({ ok: false, error: "not_in_channel" });
      return send({ ok: true, channel: body.channel, ts: `1800000000.${String(posts.length).padStart(6, "0")}` });
    }
    if (method === "users.info") {
      usersInfoCalls++;
      if (usersInfoMode === "ratelimited") { res.writeHead(429, { "retry-after": "3" }); return res.end(); }
      const u = USERS[url.searchParams.get("user") ?? ""];
      return send(u ? { ok: true, user: u } : { ok: false, error: "user_not_found" });
    }
    send({ ok: false, error: "unknown_method" });
  });
});

let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance;
let alice: string; let ws: string; let other: string; let account = "";
let ingest: ReturnType<typeof createIngestRegistry>;
let channels: ReturnType<typeof createDeliveryRegistry>;
let n = 0;
const nowMs = Date.now();

function signed(body: unknown, opts: { ts?: number; secret?: string } = {}) {
  const raw = JSON.stringify(body);
  const ts = opts.ts ?? Math.floor(nowMs / 1000);
  const sig = `v0=${createHmac("sha256", opts.secret ?? SIGNING).update(`v0:${ts}:${raw}`).digest("hex")}`;
  return app.inject({ method: "POST", url: "/ingest/slack", payload: raw, headers: { "content-type": "application/json", "x-slack-request-timestamp": String(ts), "x-slack-signature": sig } });
}
const envelope = (event: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  type: "event_callback", team_id: TEAM, api_app_id: APP, event_id: `Ev${++n}${Date.now()}`, event_time: Math.floor(nowMs / 1000),
  authorizations: [{ team_id: TEAM, user_id: "U0TICKZY", is_bot: true }], is_ext_shared_channel: true, event, ...over,
});
const msg = (user: string, text: string, extra: Record<string, unknown> = {}) => ({ type: "message", channel: "C0CUST", user, text, ts: `${1700000000 + ++n}.000100`, ...extra });
async function drain(final = true) {
  const pending = await t.owner.query("SELECT id, workspace_id FROM inbound_events WHERE status = 'received' ORDER BY received_at");
  for (const ev of pending.rows) await processInboundEvent(t.database.db, ingest, { workspaceId: ev.workspace_id, inboundEventId: ev.id, finalAttempt: final }, () => undefined);
}
async function deliver(event: Record<string, unknown>, over: Record<string, unknown> = {}) {
  const body = envelope(event, over);
  const res = await signed(body);
  expect(res.statusCode).toBe(200);
  await drain();
  return body;
}
const message = async (channel: string, ts: string) => (await t.owner.query("SELECT * FROM messages WHERE source = 'slack' AND external_id = $1", [`${channel}:${ts}`])).rows[0];
const issueOf = async (id: string) => (await t.owner.query("SELECT * FROM issues WHERE id = $1", [id])).rows[0];

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  const api = createSlackApi({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, baseUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}` });
  const vault = createVault(localKeyWrapper(parseKeyring(KEYS)));
  ingest = createIngestRegistry([slackEventsChannel({ signingSecret: SIGNING, api, vault, now: () => nowMs })]);
  t = await setupTestApp();
  channels = createDeliveryRegistry([slackDeliveryAdapter({ db: t.database.db, api, vault })]);
  app = await buildApp({ config: { ...testConfig, SLACK_CLIENT_ID: CLIENT_ID, SLACK_CLIENT_SECRET: CLIENT_SECRET, TOKEN_ENCRYPTION_KEYS: KEYS }, database: t.database, email: t.email, slackApi: api, ingest, channels, now: () => nowMs });
  alice = await t.createUser("alice@example.com");
  const mk = async (slug: string, prefix: string) => (await app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: slug, slug, issue_prefix: prefix } })).json().id as string;
  ws = await mk("acme", "ACME");
  other = await mk("other", "OTH");
  // Install (real flow) and configure channels.
  const start = await app.inject({ method: "POST", url: "/v1/channels/slack/install", headers: auth(alice, ws) });
  const cookie = start.cookies.find((c) => c.name === "__Host-tz_slack")!.value;
  const state = new URL(start.json().url).searchParams.get("state");
  await app.inject({ url: `/v1/channels/slack/oauth/callback?code=x&state=${state}`, headers: { ...auth(alice), cookie: `__Host-tz_slack=${cookie}` } });
  account = (await app.inject({ method: "POST", url: "/v1/accounts", headers: auth(alice, ws), payload: { name: "Globex" } })).json().id;
  const cfg = await app.inject({ method: "PATCH", url: "/v1/channels/slack/channels", headers: auth(alice, ws), payload: { channels: [
    { slack_channel_id: "C0CUST", enabled: true, endpoint_type: "customer", default_account_id: account }, { slack_channel_id: "C0INT", enabled: true, endpoint_type: "internal" }] } });
  expect(cfg.statusCode).toBe(200);
});
afterAll(async () => { await app.close(); await t.teardown(); fake.closeAllConnections(); fake.close(); });

describe("Slack events: authenticity (ADR-039)", () => {
  it("refuses bad or stale signatures before anything is parsed; answers url_verification only when signed", async () => {
    const body = { type: "url_verification", token: "x", challenge: "c-123" };
    expect((await signed(body, { secret: "wrong-signing-secret-000000" })).statusCode).toBe(401);
    expect((await signed(body, { ts: Math.floor(nowMs / 1000) - 301 })).statusCode).toBe(401);
    const ok = await signed(body);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ challenge: "c-123" });
    expect((await app.inject({ method: "POST", url: "/ingest/slack", payload: "{}", headers: { "content-type": "application/json" } })).statusCode).toBe(401);
  });
});

describe("Slack events: customer messages (thread mode)", () => {
  let root = "";
  it("a customer's top-level message opens an issue for the channel's account; Slack's retry is a duplicate", async () => {
    const m = msg("U0HANK", "Export to <https://app.globex.com/x|CSV> fails for <@U0MAYA>\nsince Monday");
    root = m.ts;
    const body = await deliver(m);
    const row = await message("C0CUST", root);
    expect(row).toMatchObject({ direction: "in", body_text: "Export to CSV (https://app.globex.com/x) fails for @Maya\nsince Monday", delivery_state: "received" });
    const issue = await issueOf(row.issue_id);
    expect(issue).toMatchObject({ title: "Export to CSV (https://app.globex.com/x) fails for @Maya", status_category: "triage", account_id: account, channel_kind: "slack" });
    const ids = await t.owner.query("SELECT kind, external_key FROM contact_identities WHERE contact_id = $1 ORDER BY kind", [row.author_id]);
    expect(ids.rows).toEqual([{ kind: "email", external_key: "hank@globex.com" }, { kind: "slack", external_key: "T0CUST:U0HANK" }]);
    const again = await signed(body); // Slack retry: same event_id
    expect(again.json()).toEqual({ ok: true, duplicate: true });
  });

  it("thread replies join the issue; a new top-level message opens another; a known email contact is reused", async () => {
    await deliver(msg("U0HANK", "Any update?", { thread_ts: root }));
    const reply = (await t.owner.query("SELECT issue_id FROM messages WHERE source = 'slack' ORDER BY created_at DESC LIMIT 1")).rows[0];
    expect(reply.issue_id).toBe((await message("C0CUST", root)).issue_id);
    // Lisa already wrote by email: her Slack identity joins that contact.
    const contact = newId("contact");
    await t.owner.query("INSERT INTO contacts (id, workspace_id, name, account_source) VALUES ($1, $2, 'Lisa', 'auto')", [contact, ws]);
    await t.owner.query("INSERT INTO contact_identities (id, workspace_id, contact_id, kind, external_key) VALUES ($1, $2, $3, 'email', 'lisa@globex.com')", [newId("contactIdentity"), ws, contact]);
    const m = msg("U0LISA", "Separate question about SSO");
    await deliver(m);
    const lisa = await message("C0CUST", m.ts);
    expect(lisa.author_id).toBe(contact);
    expect(lisa.issue_id).not.toBe(reply.issue_id);
  });

  it("ignored: bots and apps (loop guard), joins, internal and unconfigured channels, other apps, unknown users", async () => {
    const count = async () => Number((await t.owner.query("SELECT count(*)::int AS n FROM messages WHERE source = 'slack'")).rows[0].n);
    const before = await count();
    await deliver(msg("U0HANK", "from our bot", { bot_id: "B0TICKZY" }));
    await deliver({ type: "message", subtype: "bot_message", channel: "C0CUST", text: "x", ts: "1700000999.000001", bot_id: "B1" });
    await deliver(msg("U0HANK", "app post", { app_id: "A0OTHER" }));
    await deliver(msg("U0BOT", "a bot user"));
    await deliver(msg("U0HANK", "joined", { subtype: "channel_join" }));
    await deliver(msg("U0HANK", "internal chatter", { channel: "C0INT" }));
    await deliver(msg("U0HANK", "random channel", { channel: "C0OTHER" }));
    await deliver(msg("U0HANK", "wrong app"), { api_app_id: "A0SOMEONEELSE" });
    await deliver(msg("U0NOBODY", "who?"));
    expect(await count()).toBe(before);
  });
});

describe("Slack events: our team in the channel", () => {
  it("a teammate's reply in an issue thread is the team's reply (member by email, already sent) → waiting on customer", async () => {
    const root = (await t.owner.query("SELECT external_id, issue_id FROM messages WHERE source = 'slack' AND direction = 'in' ORDER BY created_at LIMIT 1")).rows[0];
    const ts = root.external_id.split(":")[1];
    const m = msg("U0MAYA", "Looking into it now", { thread_ts: ts });
    await deliver(m);
    const row = await message("C0CUST", m.ts);
    expect(row).toMatchObject({ direction: "out", visibility: "public", author_type: "member", author_id: alice, delivery_state: "sent", issue_id: root.issue_id });
    expect(row.meta).toMatchObject({ sent_from_slack: true, slack_user_name: "Maya" });
    expect((await issueOf(root.issue_id)).status_category).toBe("waiting_on_customer");
    const outbox = await t.owner.query("SELECT payload FROM outbox WHERE type = 'message.created' AND payload->>'message_id' = $1", [row.id]);
    expect(outbox.rows[0].payload.deliver).toBe(false); // never re-sent to Slack
    // A teammate without a Tickzy account: the team, with their Slack name.
    const m2 = msg("U0SAM", "Adding Sam's notes", { thread_ts: ts });
    await deliver(m2);
    expect(await message("C0CUST", m2.ts)).toMatchObject({ author_type: "system", author_id: null, direction: "out" });
    const tl = (await app.inject({ url: `/v1/issues/${root.issue_id}/timeline`, headers: auth(alice, ws) })).json();
    const names = tl.data.filter((i: { kind: string }) => i.kind === "message").map((i: { message: { author: { name: string | null } } }) => i.message.author.name);
    expect(names).toContain("Sam");
  });

  it("a teammate's top-level message (no issue thread) is not a customer request", async () => {
    const m = msg("U0MAYA", "Reminder: maintenance tonight");
    await deliver(m);
    expect(await message("C0CUST", m.ts)).toBeUndefined();
  });
});

describe("Slack replies from Tickzy (T-306a, ADR-040)", () => {
  let issueId = ""; let rootTs = "";
  const reply = async (body: string) => (await app.inject({ method: "POST", url: `/v1/issues/${issueId}/messages`, headers: auth(alice, ws), payload: { body, visibility: "public" } })).json();
  const send = (id: string, retryCount = 0) => deliverPendingMessage(t.database.db, channels, { workspaceId: ws, messageId: id, retryCount });

  it("Slack is deliverable; a public reply is posted into the customer's thread under the agent's name, escaped", async () => {
    expect((await app.inject({ url: "/v1/channels/delivery", headers: auth(alice, ws) })).json().deliverable).toContain("slack");
    const m = msg("U0HANK", "Can someone help with billing?");
    rootTs = m.ts;
    await deliver(m);
    issueId = (await message("C0CUST", rootTs)).issue_id;
    await app.inject({ method: "PATCH", url: "/v1/auth/me", headers: auth(alice), payload: { name: "Alice Admin" } }).catch(() => undefined);
    const r = await reply("Sure <!channel> — see <https://evil.example|your invoice> & reply");
    expect(r.delivery_state).toBe("pending");
    expect(await send(r.id)).toBe("sent");
    expect(posts.at(-1)).toMatchObject({
      channel: "C0CUST", thread_ts: rootTs, unfurl_links: false, contentType: "application/json; charset=utf-8",
      text: "Sure &lt;!channel&gt; — see &lt;https://evil.example|your invoice&gt; &amp; reply",
    });
    expect(String(posts.at(-1)!.username)).toMatch(/\(acme\)$/);
    const row = (await t.owner.query("SELECT delivery_state, external_id FROM messages WHERE id = $1", [r.id])).rows[0];
    expect(row).toEqual({ delivery_state: "sent", external_id: `C0CUST:1800000000.${String(posts.length).padStart(6, "0")}` });
    // Regression (found by the browser run): success is announced, so an open timeline leaves "Sending…".
    const delivered = await t.owner.query("SELECT payload FROM outbox WHERE type = 'message.delivered' AND payload->>'message_id' = $1", [r.id]);
    expect(delivered.rows[0].payload.issue_id).toBe(issueId);
  });

  it("Slack's echo of our own post never becomes a customer message", async () => {
    const before = Number((await t.owner.query("SELECT count(*)::int AS n FROM messages WHERE issue_id = $1", [issueId])).rows[0].n);
    const [ch, ts] = (await t.owner.query("SELECT external_id FROM messages WHERE issue_id = $1 AND direction = 'out' ORDER BY created_at DESC LIMIT 1", [issueId])).rows[0].external_id.split(":");
    await deliver({ type: "message", channel: ch, text: "Sure", ts, thread_ts: rootTs, bot_id: "B0TICKZY", app_id: APP });
    expect(Number((await t.owner.query("SELECT count(*)::int AS n FROM messages WHERE issue_id = $1", [issueId])).rows[0].n)).toBe(before);
  });

  it("not in the channel → fails at once with a readable reason; rate limits are retried, then fail after the last attempt", async () => {
    postMode = "not_in_channel";
    try {
      const r = await reply("Hello?");
      expect(await send(r.id)).toBe("failed");
      expect((await t.owner.query("SELECT meta FROM messages WHERE id = $1", [r.id])).rows[0].meta.delivery_error).toMatch(/not in this Slack channel/);
      postMode = "ratelimited";
      const r2 = await reply("Busy?");
      await expect(send(r2.id)).rejects.toThrow(/ratelimited/);
      expect((await t.owner.query("SELECT delivery_state FROM messages WHERE id = $1", [r2.id])).rows[0].delivery_state).toBe("pending");
      expect(await send(r2.id, QUEUE_RETRY_LIMIT)).toBe("failed");
    } finally { postMode = "ok"; }
  });

  it("over 4,000 characters fails with an explanation instead of being cut", async () => {
    const r = await reply("x".repeat(4001));
    expect(await send(r.id)).toBe("failed");
    expect((await t.owner.query("SELECT meta FROM messages WHERE id = $1", [r.id])).rows[0].meta.delivery_error).toBe("Slack replies are limited to 4,000 characters.");
  });
});

describe("Slack formatting (T-305b-2, ADR-035)", () => {
  const rich = (...elements: unknown[]) => [{ type: "rich_text", block_id: "b", elements: [{ type: "rich_text_section", elements }] },
    { type: "section", text: { type: "mrkdwn", text: "app block" }, accessory: { type: "image", image_url: "https://tracker.example/p.gif" } }];
  it("a customer's formatted message keeps its formatting; only trimmed rich text is stored with the event", async () => {
    const m = msg("U0HANK", "Export is *broken* for <@U0MAYA>, see <https://status.globex.com|status>", { blocks: rich(
      { type: "text", text: "Export is " }, { type: "text", text: "broken", style: { bold: true } }, { type: "text", text: " for " }, { type: "user", user_id: "U0MAYA" },
      { type: "text", text: ", see " }, { type: "link", url: "https://status.globex.com", text: "status" }, { type: "link", url: "javascript:alert(1)", text: "" }) });
    await deliver(m);
    const row = await message("C0CUST", m.ts);
    expect(row.body_text).toBe("Export is *broken* for @Maya, see status (https://status.globex.com)");
    expect(row.body_ast).toEqual({ v: 1, blocks: [{ t: "p", c: [{ t: "text", v: "Export is " }, { t: "text", v: "broken", m: ["b"] }, { t: "text", v: " for @Maya, see " },
      { t: "link", href: "https://status.globex.com/", c: [{ t: "text", v: "status" }] }, { t: "text", v: "javascript:alert(1)" }] }] });
    const stored = JSON.stringify((await t.owner.query("SELECT payload FROM inbound_events WHERE channel = 'slack' AND payload->'event'->>'ts' = $1", [m.ts])).rows[0].payload);
    expect(stored).not.toContain("tracker.example");
    expect(stored).not.toContain("\"blocks\"");
    const tl = (await app.inject({ url: `/v1/issues/${row.issue_id}/timeline`, headers: auth(alice, ws) })).json();
    const item = tl.data.find((i: { kind: string; message?: { id: string } }) => i.kind === "message" && i.message!.id === row.id);
    expect(item.message.body.ast).toEqual(row.body_ast);
  });

  it("plain messages store no tree; a teammate's formatted reply and an edit carry formatting; an edit to plain clears it", async () => {
    const m = msg("U0HANK", "Plain question", { blocks: rich({ type: "text", text: "Plain question" }) });
    await deliver(m);
    expect((await message("C0CUST", m.ts)).body_ast).toBeNull();
    const reply = msg("U0MAYA", "Try `--force`", { thread_ts: m.ts, blocks: rich({ type: "text", text: "Try " }, { type: "text", text: "--force", style: { code: true } }) });
    await deliver(reply);
    expect((await message("C0CUST", reply.ts)).body_ast).toEqual({ v: 1, blocks: [{ t: "p", c: [{ t: "text", v: "Try " }, { t: "text", v: "--force", m: ["code"] }] }] });
    const edit = (text: string, blocks: unknown) => deliver({ type: "message", subtype: "message_changed", hidden: true, channel: "C0CUST", ts: `${m.ts}7`,
      message: { type: "message", user: "U0HANK", text, ts: m.ts, edited: { user: "U0HANK", ts: "1" }, blocks } });
    await edit("Plain ~question~ for <@U0MAYA>", rich({ type: "text", text: "Plain " }, { type: "text", text: "question", style: { strike: true } }, { type: "text", text: " for " }, { type: "user", user_id: "U0MAYA" }));
    let row = await message("C0CUST", m.ts);
    expect(row.body_text).toBe("Plain ~question~ for @Maya"); // mentions in edits now resolve too
    expect(row.body_ast.blocks[0].c).toEqual([{ t: "text", v: "Plain " }, { t: "text", v: "question", m: ["s"] }, { t: "text", v: " for @Maya" }]);
    await edit("Plain ~question~ for <@U0MAYA>", rich({ type: "text", text: "Plain question for " }, { type: "user", user_id: "U0MAYA" }));
    row = await message("C0CUST", m.ts);
    expect(row.body_ast).toBeNull(); // same text, formatting removed → the tree goes
    const edits = await t.owner.query("SELECT count(*)::int AS n FROM issue_events WHERE issue_id = $1 AND type = 'issue.message_edited'", [row.issue_id]);
    expect(edits.rows[0].n).toBe(2);
  });
});

describe("Slack events: edits, deletes, failures, uninstall", () => {
  it("an edit replaces the text and is noted on the timeline; a delete erases the text", async () => {
    const m = msg("U0HANK", "My password is hunter2");
    await deliver(m);
    let row = await message("C0CUST", m.ts);
    await deliver({ type: "message", subtype: "message_changed", hidden: true, channel: "C0CUST", ts: `${m.ts}9`, message: { type: "message", user: "U0HANK", text: "Fixed typo", ts: m.ts, edited: { user: "U0HANK", ts: "1" } } });
    row = await message("C0CUST", m.ts);
    expect(row.body_text).toBe("Fixed typo");
    expect(row.edited_at).not.toBeNull();
    const events = async () => (await t.owner.query("SELECT type, data FROM issue_events WHERE issue_id = $1 AND type LIKE 'issue.message_%' ORDER BY id", [row.issue_id])).rows;
    expect((await events()).map((e) => e.type)).toEqual(["issue.message_edited"]);
    await t.owner.query("INSERT INTO ai_actions (id, workspace_id, issue_id, route, provider, model, input_refs, cost_nano_usd, day, result) SELECT 'aia_del', workspace_id, issue_id, 'triage', 'fake', 'm', ARRAY[id], 1, current_date, '{\"reason\":\"typo\"}' FROM messages WHERE id = $1", [row.id]);
    await deliver({ type: "message", subtype: "message_deleted", hidden: true, channel: "C0CUST", ts: `${m.ts}8`, deleted_ts: m.ts });
    expect((await t.owner.query("SELECT result FROM ai_actions WHERE id = 'aia_del'")).rows).toEqual([{ result: null }]); // ADR-060
    row = await message("C0CUST", m.ts);
    expect(row).toMatchObject({ body_text: "" });
    expect(row.deleted_at).not.toBeNull();
    expect((await events()).map((e) => e.type)).toEqual(["issue.message_edited", "issue.message_deleted"]);
    const issue = await issueOf(row.issue_id);
    const tl = (await app.inject({ url: `/v1/issues/${issue.id}/timeline`, headers: auth(alice, ws) })).json();
    expect(JSON.stringify(tl)).not.toContain("hunter2");
    expect(tl.data.filter((i: { kind: string }) => i.kind === "message")).toHaveLength(0); // deleted messages are not shown
  });

  it("Slack rate limits on the user lookup retry the event instead of dropping it", async () => {
    usersInfoMode = "ratelimited";
    const m = msg("U0NEWBIE", "First message from a new person");
    try {
      const res = await signed(envelope(m));
      expect(res.statusCode).toBe(200);
      await expect(drain(false)).rejects.toThrow(/ratelimited/);
      expect((await t.owner.query("SELECT status, attempts FROM inbound_events WHERE payload->'event'->>'ts' = $1", [m.ts])).rows[0]).toMatchObject({ status: "received", attempts: 1 });
    } finally { usersInfoMode = "normal"; }
    USERS.U0NEWBIE = { id: "U0NEWBIE", team_id: "T0CUST", profile: { display_name: "Newbie" } };
    await drain();
    expect(await message("C0CUST", m.ts)).toMatchObject({ body_text: "First message from a new person" });
  });

  it("users are looked up once per process (cache)", async () => {
    const before = usersInfoCalls;
    await deliver(msg("U0HANK", "Cached sender"));
    expect(usersInfoCalls).toBe(before);
  });

  it("app_uninstalled revokes the connection: token deleted, channels disabled, audited; later events are ignored", async () => {
    await deliver({ type: "app_uninstalled" });
    const conn = (await t.owner.query("SELECT status, credentials_enc FROM channel_connections WHERE workspace_id = $1 AND kind = 'slack'", [ws])).rows[0];
    expect(conn).toEqual({ status: "revoked", credentials_enc: null });
    const eps = await t.owner.query("SELECT DISTINCT status FROM channel_endpoints WHERE workspace_id = $1 AND kind = 'slack_channel'", [ws]);
    expect(eps.rows).toEqual([{ status: "disabled" }]);
    const audit = await t.owner.query("SELECT actor_type, metadata FROM audit_log WHERE workspace_id = $1 AND action = 'slack.disconnected'", [ws]);
    expect(audit.rows[0]).toMatchObject({ actor_type: "system", metadata: { reason: "app_uninstalled" } });
    const res = await signed(envelope(msg("U0HANK", "after uninstall")));
    expect(res.json()).toEqual({ ok: true }); // no active connection routes it: acknowledged, nothing kept
  });

  it("after uninstall a reply fails at once: Slack is disconnected", async () => {
    const r = (await app.inject({ method: "POST", url: `/v1/issues/${(await t.owner.query("SELECT issue_id FROM messages WHERE source = 'slack' AND workspace_id = $1 LIMIT 1", [ws])).rows[0].issue_id}/messages`, headers: auth(alice, ws), payload: { body: "Still there?", visibility: "public" } })).json();
    expect(await deliverPendingMessage(t.database.db, channels, { workspaceId: ws, messageId: r.id, retryCount: 0 })).toBe("failed");
    expect((await t.owner.query("SELECT meta FROM messages WHERE id = $1", [r.id])).rows[0].meta.delivery_error).toMatch(/no longer connected|disconnected/);
  });

  it("nothing leaks across workspaces", async () => {
    expect(Number((await t.owner.query("SELECT count(*)::int AS n FROM messages WHERE workspace_id = $1", [other])).rows[0].n)).toBe(0);
  });
});
