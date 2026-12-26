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
import { ERASED_TITLE, runDueSlackErasures } from "./erasure.ts";

/** T-310a (ADR-044): Slack data is erased 30 days after Slack is disconnected; reconnecting stops the clock. */
const CLIENT_ID = "1111.2222";
const CLIENT_SECRET = "slack-client-secret-0123";
const SIGNING = "slack-signing-secret-0123456789";
const KEYS = `k1:${randomBytes(32).toString("base64")}`;
const BOT_TOKEN = ["xoxb", "1", "2", randomBytes(8).toString("hex")].join("-");
const TEAM = "T0ACME";
const APP = "A0APP";
const USERS: Record<string, unknown> = {
  U0HANK: { id: "U0HANK", team_id: "T0CUST", profile: { email: "hank@globex.com", display_name: "Hank Scorpio" } },
  U0LISA: { id: "U0LISA", team_id: "T0CUST", profile: { email: "lisa@globex.com", display_name: "Lisa (Slack)" } },
  U0BART: { id: "U0BART", team_id: "T0CUST", profile: { email: "bart@globex.com", display_name: "Bart" } },
  U0MAYA: { id: "U0MAYA", team_id: TEAM, profile: { email: "alice@example.com", display_name: "Maya" } },
};
const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const url = new URL(req.url!, "http://x");
    const method = url.pathname.replace("/api/", "");
    const send = (j: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    if (method === "oauth.v2.access") return send({ ok: true, access_token: BOT_TOKEN, token_type: "bot", scope: "channels:read", bot_user_id: "U0TICKZY", app_id: APP, team: { id: TEAM, name: "Acme Slack" } });
    if (req.headers.authorization !== `Bearer ${BOT_TOKEN}`) return send({ ok: false, error: "invalid_auth" });
    if (method === "conversations.list") return send({ ok: true, channels: [{ id: "C0CUST", name: "globex-support", is_member: true, is_ext_shared: true }], response_metadata: { next_cursor: "" } });
    if (method === "users.info") {
      const u = USERS[url.searchParams.get("user") ?? ""];
      return send(u ? { ok: true, user: u } : { ok: false, error: "user_not_found" });
    }
    send({ ok: true });
  });
});

let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance;
let alice = ""; let bob = ""; let ws = ""; let account = "";
let ingest: ReturnType<typeof createIngestRegistry>;
let n = 0;
const nowMs = Date.now();

function signed(body: unknown) {
  const raw = JSON.stringify(body);
  const ts = Math.floor(nowMs / 1000);
  const sig = `v0=${createHmac("sha256", SIGNING).update(`v0:${ts}:${raw}`).digest("hex")}`;
  return app.inject({ method: "POST", url: "/ingest/slack", payload: raw, headers: { "content-type": "application/json", "x-slack-request-timestamp": String(ts), "x-slack-signature": sig } });
}
async function deliver(event: Record<string, unknown>) {
  const res = await signed({ type: "event_callback", team_id: TEAM, api_app_id: APP, event_id: `Ev${++n}${Date.now()}`, event_time: Math.floor(nowMs / 1000),
    authorizations: [{ team_id: TEAM, user_id: "U0TICKZY", is_bot: true }], is_ext_shared_channel: true, event });
  expect(res.statusCode).toBe(200);
  const pending = await t.owner.query("SELECT id, workspace_id FROM inbound_events WHERE status = 'received' ORDER BY received_at");
  for (const ev of pending.rows) await processInboundEvent(t.database.db, ingest, { workspaceId: ev.workspace_id, inboundEventId: ev.id, finalAttempt: true }, () => undefined);
}
const msg = (user: string, text: string, extra: Record<string, unknown> = {}) => ({ type: "message", channel: "C0CUST", user, text, ts: `${1700000000 + ++n}.000100`, ...extra });
async function install() {
  const start = await app.inject({ method: "POST", url: "/v1/channels/slack/install", headers: auth(alice, ws) });
  const cookie = start.cookies.find((c) => c.name === "__Host-tz_slack")!.value;
  const state = new URL(start.json().url).searchParams.get("state");
  const back = await app.inject({ url: `/v1/channels/slack/oauth/callback?code=x&state=${state}`, headers: { ...auth(alice), cookie: `__Host-tz_slack=${cookie}` } });
  expect(String(back.headers.location)).toContain("connected=1");
  const cfg = await app.inject({ method: "PATCH", url: "/v1/channels/slack/channels", headers: auth(alice, ws), payload: { channels: [
    { slack_channel_id: "C0CUST", enabled: true, endpoint_type: "customer", default_account_id: account }] } });
  expect(cfg.statusCode).toBe(200);
}
const status = async () => (await app.inject({ url: "/v1/channels/slack", headers: auth(alice, ws) })).json();
const disconnect = async () => expect((await app.inject({ method: "DELETE", url: "/v1/channels/slack", headers: auth(alice, ws) })).statusCode).toBe(204);
const q = async (text: string, params: unknown[] = []) => (await t.owner.query(text, params)).rows;
const dueNow = () => t.owner.query("UPDATE channel_connections SET erase_after = now() - interval '1 minute' WHERE workspace_id = $1 AND status = 'revoked' AND erased_at IS NULL", [ws]);

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  const api = createSlackApi({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, baseUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}` });
  const vault = createVault(localKeyWrapper(parseKeyring(KEYS)));
  ingest = createIngestRegistry([slackEventsChannel({ signingSecret: SIGNING, api, vault, now: () => nowMs })]);
  t = await setupTestApp();
  app = await buildApp({ config: { ...testConfig, SLACK_CLIENT_ID: CLIENT_ID, SLACK_CLIENT_SECRET: CLIENT_SECRET, TOKEN_ENCRYPTION_KEYS: KEYS }, database: t.database, email: t.email, slackApi: api, ingest, now: () => nowMs });
  alice = await t.createUser("alice@example.com");
  bob = await t.createUser("bob@example.com");
  ws = (await app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: "Acme", slug: "acme", issue_prefix: "ACME" } })).json().id;
  await t.owner.query("INSERT INTO memberships (id, workspace_id, user_id, role) VALUES ($1, $2, $3, 'agent')", [newId("membership"), ws, bob]);
  account = (await app.inject({ method: "POST", url: "/v1/accounts", headers: auth(alice, ws), payload: { name: "Globex" } })).json().id;
  // Lisa was a contact before Slack (from the CRM), with her own name and email.
  expect((await app.inject({ method: "POST", url: "/v1/contacts", headers: auth(alice, ws), payload: { name: "Lisa Ray", email: "lisa@globex.com" } })).statusCode).toBe(201);
  await install();
});
afterAll(async () => { await app.close(); await t.teardown(); fake.closeAllConnections(); fake.close(); });

describe("Slack data erasure (T-310a, ADR-044)", () => {
  let hankIssue = ""; let hankContact = ""; let lisaContact = ""; let bartContact = ""; let uiReply = ""; let connection = "";

  it("disconnecting starts a 30-day clock (nothing is erased yet); reconnecting the same Slack workspace stops it", async () => {
    await deliver(msg("U0HANK", "Our export to S3 keeps failing with code 7731"));
    const [hank] = await q("SELECT m.id, m.issue_id, m.author_id FROM messages m WHERE m.body_text LIKE 'Our export%'");
    hankIssue = hank.issue_id; hankContact = hank.author_id;
    const [first] = await q("SELECT external_id FROM messages WHERE id = (SELECT id FROM messages WHERE issue_id = $1 ORDER BY created_at LIMIT 1)", [hankIssue]);
    const parentTs = String(first.external_id).split(":")[1];
    await deliver(msg("U0LISA", "Same here, plus invoices are late", { thread_ts: parentTs }));
    await deliver(msg("U0MAYA", "Looking into it now", { thread_ts: parentTs })); // our team, written in Slack
    // Bart first wrote in Slack, later also by email: Tickzy knows him from email too.
    await deliver(msg("U0BART", "Also: SSO login loops", { thread_ts: parentTs }));
    bartContact = (await q("SELECT author_id FROM messages WHERE body_text LIKE 'Also: SSO%'"))[0].author_id;
    const [conv] = await q("SELECT conversation_id FROM messages WHERE issue_id = $1 LIMIT 1", [hankIssue]);
    await t.owner.query("INSERT INTO messages (id, workspace_id, conversation_id, issue_id, direction, visibility, author_type, author_id, body_text, source, delivery_state) VALUES ($1, $2, $3, $4, 'in', 'public', 'contact', $5, 'Following up by email', 'email', 'received')",
      [newId("message"), ws, conv.conversation_id, hankIssue, bartContact]);
    lisaContact = (await q("SELECT contact_id FROM contact_identities WHERE kind = 'email' AND external_key = 'lisa@globex.com'"))[0].contact_id;
    uiReply = (await app.inject({ method: "POST", url: `/v1/issues/${hankIssue}/messages`, headers: auth(alice, ws), payload: { body: "Fixed in 4.2, written in Tickzy", visibility: "public" } })).json().id;
    expect((await app.inject({ method: "PATCH", url: `/v1/issues/${hankIssue}`, headers: auth(alice, ws), payload: { title: "S3 export failure" } })).statusCode).toBe(200);
    connection = (await status()).connection.id;
    // AI answers (ADR-060): one read a Slack message, the other only the email. The AI had also set a title from Slack.
    const [mail] = await q("SELECT id FROM messages WHERE body_text = 'Following up by email'");
    for (const [ref, reason] of [[hank.id, "Export 7731 is broken"], [mail.id, "From the email"]]) {
      await t.owner.query("INSERT INTO ai_actions (id, workspace_id, issue_id, route, provider, model, input_refs, cost_nano_usd, day, status, result) VALUES ($1, $2, $3, 'triage', 'fake', 'm', $4, 5, current_date, 'succeeded', $5)",
        [newId("aiAction"), ws, hankIssue, [ref], JSON.stringify({ reason })]);
    }
    await t.owner.query("INSERT INTO issue_events (workspace_id, issue_id, type, actor_type, data) VALUES ($1, $2, 'issue.updated', 'ai', $3)", [ws, hankIssue, JSON.stringify({ changes: { title: { from: "Our export to S3", to: "Our export fails (7731)" } } })]);

    await disconnect();
    const s = await status();
    expect(s.connection).toBeNull();
    expect(s.pending_erasure).toHaveLength(1);
    expect(s.pending_erasure[0]).toMatchObject({ id: connection, team_name: "Acme Slack" });
    const days = (Date.parse(s.pending_erasure[0].erase_after) - Date.parse(s.pending_erasure[0].revoked_at)) / 86_400_000;
    expect(days).toBeCloseTo(30, 3);
    expect(await runDueSlackErasures(t.database.db)).toBe(0); // not due
    expect((await q("SELECT count(*)::int AS n FROM messages WHERE source = 'slack' AND body_text <> ''"))[0].n).toBe(4);

    await install(); // same Slack workspace
    const back = await status();
    expect(back.connection.id).toBe(connection); // the same connection continues
    expect(back.pending_erasure).toEqual([]);
    expect((await q("SELECT erase_after FROM channel_connections WHERE id = $1", [connection]))[0].erase_after).toBeNull();
  });

  it("after the grace period, everything obtained from Slack is erased; the team's own records stay", async () => {
    await disconnect();
    await dueNow();
    expect(await runDueSlackErasures(t.database.db)).toBe(1);
    // Messages from Slack (customer, our team in Slack): emptied, marked, hidden from search. The reply written in Tickzy stays.
    const slack = await q("SELECT body_text, body_ast, meta, deleted_at FROM messages WHERE source = 'slack' ORDER BY created_at");
    expect(slack).toHaveLength(4);
    for (const m of slack) expect(m).toMatchObject({ body_text: "", body_ast: null, meta: { erased: "slack_disconnected" } });
    expect(slack.every((m) => m.deleted_at)).toBe(true);
    expect((await q("SELECT count(*)::int AS n FROM messages WHERE search @@ to_tsquery('simple', '7731')"))[0].n).toBe(0);
    expect((await q("SELECT body_text FROM messages WHERE id = $1", [uiReply]))[0].body_text).toBe("Fixed in 4.2, written in Tickzy");
    // The issue stays, under a neutral title; the old title is gone from its history too.
    expect((await q("SELECT title FROM issues WHERE id = $1", [hankIssue]))[0].title).toBe(ERASED_TITLE);
    const history = await q("SELECT data FROM issue_events WHERE issue_id = $1 AND type = 'issue.updated'", [hankIssue]);
    expect(history[0].data.changes.title).toEqual({ from: "(removed)", to: "S3 export failure" });
    expect(JSON.stringify(await q("SELECT data FROM issue_events WHERE issue_id = $1", [hankIssue]))).not.toContain("Our export");
    expect(history.at(-1).data.changes.title).toEqual({ from: "(removed)", to: "(removed)" }); // the AI's title came from Slack
    // What the AI answered about Slack messages is gone, the record of the call stays; the answer about the email stays.
    expect((await q("SELECT result, status, cost_nano_usd::int AS cost FROM ai_actions WHERE issue_id = $1 ORDER BY id", [hankIssue]))).toEqual([{ result: null, status: "succeeded", cost: 5 }, { result: { reason: "From the email" }, status: "succeeded", cost: 5 }]);
    // Hank came from Slack only: nameless, no identities left. Lisa existed before: keeps her name and email, loses the Slack link.
    expect((await q("SELECT name FROM contacts WHERE id = $1", [hankContact]))[0].name).toBe("");
    expect(await q("SELECT kind FROM contact_identities WHERE contact_id = $1", [hankContact])).toEqual([]);
    expect((await q("SELECT name FROM contacts WHERE id = $1", [lisaContact]))[0].name).toBe("Lisa Ray");
    expect((await q("SELECT kind, external_key FROM contact_identities WHERE contact_id = $1", [lisaContact])).map((r) => r.kind)).toEqual(["email"]);
    expect((await q("SELECT name FROM contacts WHERE id = $1", [bartContact]))[0].name).toBe("Bart");
    expect((await q("SELECT kind FROM contact_identities WHERE contact_id = $1", [bartContact])).map((r) => r.kind)).toEqual(["email"]);
    expect((await q("SELECT body_text FROM messages WHERE author_id = $1 AND source = 'email'", [bartContact]))[0].body_text).toBe("Following up by email");
    expect(await q("SELECT 1 FROM contact_identities WHERE kind = 'slack'")).toEqual([]);
    // Connection: channel names, team name, raw events gone; audited with counts only.
    expect((await q("SELECT name FROM channel_endpoints WHERE connection_id = $1", [connection])).map((r) => r.name)).toEqual(["C0CUST"]);
    const [conn] = await q("SELECT settings, erased_at, credentials_enc FROM channel_connections WHERE id = $1", [connection]);
    expect(conn).toMatchObject({ settings: {}, credentials_enc: null });
    expect(conn.erased_at).toBeTruthy();
    expect((await q("SELECT count(*)::int AS n FROM inbound_events WHERE connection_id = $1", [connection]))[0].n).toBe(0);
    const [a] = await q("SELECT actor_type, metadata FROM audit_log WHERE action = 'slack.data_erased' AND target_id = $1", [connection]);
    expect(a).toMatchObject({ actor_type: "system", metadata: { messages: 4, issues: 1, contacts: 1, channels: 1 } });
    expect(JSON.stringify(a.metadata)).not.toMatch(/Hank|7731|globex/i);
    // Idempotent, and nothing pending any more.
    expect(await runDueSlackErasures(t.database.db)).toBe(0);
    expect((await status()).pending_erasure).toEqual([]);
    // The API serves the erased messages as empty, never the old text.
    const timeline = await app.inject({ url: `/v1/issues/${hankIssue}/timeline`, headers: auth(alice, ws) });
    expect(timeline.statusCode).toBe(200);
    expect(timeline.body).not.toMatch(/7731|invoices are late|Looking into it|SSO login/);
    const shown = timeline.json().data.filter((i: { kind: string }) => i.kind === "message").map((i: { message: { body: { text: string }; meta: { erased?: string } } }) => i.message);
    expect(shown.filter((m: { meta: { erased?: string } }) => m.meta.erased === "slack_disconnected")).toHaveLength(4); // explained placeholders, not silently gone
    expect(shown.some((m: { body: { text: string } }) => m.body.text === "Fixed in 4.2, written in Tickzy")).toBe(true);
  });

  it("an uninstall in Slack starts the same clock; an admin can erase at once (agents cannot; only pending connections)", async () => {
    await install(); // the old connection is erased: a new one starts
    const fresh = (await status()).connection.id;
    expect(fresh).not.toBe(connection);
    await deliver(msg("U0HANK", "Hello again after reinstall"));
    // Merged into an issue that is not from Slack: its Slack title goes too, the other issue keeps its own (ADR-055).
    const [slackIssue] = await q("SELECT issue_id AS id FROM messages WHERE body_text = 'Hello again after reinstall'");
    const own = (await app.inject({ method: "POST", url: "/v1/issues", headers: auth(alice, ws), payload: { title: "Our own title" } })).json().id;
    expect((await app.inject({ method: "POST", url: `/v1/issues/${own}/merge`, headers: auth(alice, ws), payload: { issue: slackIssue.id } })).statusCode).toBe(200);
    const eraseActive = await app.inject({ method: "POST", url: "/v1/channels/slack/erase", headers: auth(alice, ws), payload: { connection_id: fresh } });
    expect(eraseActive.statusCode).toBe(404); // a connected Slack is never erased
    await deliver({ type: "app_uninstalled" });
    const s = await status();
    expect(s.connection).toBeNull();
    expect(s.pending_erasure.map((p: { id: string }) => p.id)).toEqual([fresh]);
    const erase = (who: string, id: string) => app.inject({ method: "POST", url: "/v1/channels/slack/erase", headers: auth(who, ws), payload: { connection_id: id } });
    expect((await erase(bob, fresh)).statusCode).toBe(403);
    expect((await erase(alice, connection)).statusCode).toBe(404); // already erased
    expect((await erase(alice, "chc_NOPE")).statusCode).toBe(404);
    const done = await erase(alice, fresh);
    expect(done.statusCode).toBe(200);
    expect(done.json()).toMatchObject({ messages: 1, channels: 1 });
    expect(await q("SELECT 1 FROM messages WHERE body_text LIKE 'Hello again%'")).toEqual([]);
    expect((await q("SELECT title FROM issues WHERE id = $1", [slackIssue.id]))[0].title).toBe(ERASED_TITLE);
    expect((await q("SELECT title FROM issues WHERE id = $1", [own]))[0].title).toBe("Our own title");
    const [a] = await q("SELECT actor_type, actor_id FROM audit_log WHERE action = 'slack.data_erased' AND target_id = $1", [fresh]);
    expect(a).toEqual({ actor_type: "user", actor_id: alice });
  });
});
