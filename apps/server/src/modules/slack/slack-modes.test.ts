import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHmac, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../app.ts";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { createSlackApi } from "../../lib/slack-api.ts";
import { createVault, localKeyWrapper, parseKeyring } from "../../lib/vault.ts";
import { createIngestRegistry } from "../ingest/channel.ts";
import { processInboundEvent } from "../ingest/processor.ts";
import { slackEventsChannel } from "./events-channel.ts";

/** T-305b-1 (ADR-042): time-window and emoji ingestion modes, end to end through signed events. */
const SIGNING = "slack-signing-secret-0123456789";
const KEYS = `k1:${randomBytes(32).toString("base64")}`;
const BOT_TOKEN = ["xoxb", "1", "2", randomBytes(8).toString("hex")].join("-");
const TEAM = "T0ACME";
const APP = "A0APP";
const USERS: Record<string, unknown> = {
  U0HANK: { id: "U0HANK", team_id: "T0CUST", profile: { display_name: "Hank" } },
  U0LISA: { id: "U0LISA", team_id: "T0CUST", profile: { display_name: "Lisa" } },
  U0MAYA: { id: "U0MAYA", team_id: TEAM, profile: { email: "alice@example.com", display_name: "Maya" } },
};
const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const url = new URL(req.url!, "http://x");
    const method = url.pathname.replace("/api/", "");
    const send = (j: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    if (method === "oauth.v2.access") return send({ ok: true, access_token: BOT_TOKEN, token_type: "bot", scope: "x", bot_user_id: "U0BOT", app_id: APP, team: { id: TEAM, name: "Acme" } });
    if (method === "conversations.list") return send({ ok: true, response_metadata: { next_cursor: "" }, channels: [
      { id: "C0TIME", name: "time-mode", is_member: true, is_ext_shared: true }, { id: "C0EMOJI", name: "emoji-mode", is_member: true, is_ext_shared: true }] });
    if (method === "users.info") { const u = USERS[url.searchParams.get("user") ?? ""]; return send(u ? { ok: true, user: u } : { ok: false, error: "user_not_found" }); }
    send({ ok: false, error: "unknown_method" });
  });
});

let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance;
let alice: string; let ws: string;
let ingest: ReturnType<typeof createIngestRegistry>;
let n = 0;
const T0 = 1_750_000_000;
const at = (seconds: number) => `${T0 + seconds}.${String(++n).padStart(6, "0")}`;
const H = 3600;

async function event(ev: Record<string, unknown>) {
  const raw = JSON.stringify({ type: "event_callback", team_id: TEAM, api_app_id: APP, event_id: `Ev${++n}${Date.now()}`, authorizations: [{ team_id: TEAM }], event: ev });
  const ts = Math.floor(Date.now() / 1000);
  const sig = `v0=${createHmac("sha256", SIGNING).update(`v0:${ts}:${raw}`).digest("hex")}`;
  expect((await app.inject({ method: "POST", url: "/ingest/slack", payload: raw, headers: { "content-type": "application/json", "x-slack-request-timestamp": String(ts), "x-slack-signature": sig } })).statusCode).toBe(200);
  const pending = await t.owner.query("SELECT id, workspace_id FROM inbound_events WHERE status = 'received' ORDER BY received_at");
  for (const e of pending.rows) await processInboundEvent(t.database.db, ingest, { workspaceId: e.workspace_id, inboundEventId: e.id, finalAttempt: true }, () => undefined);
}
const post = (channel: string, user: string, text: string, ts: string, extra: Record<string, unknown> = {}) => event({ type: "message", channel, user, text, ts, ...extra });
const issueOf = async (channel: string, ts: string) => (await t.owner.query("SELECT issue_id FROM messages WHERE external_id = $1", [`${channel}:${ts}`])).rows[0]?.issue_id as string | undefined;
const configure = (channels: unknown[]) => app.inject({ method: "PATCH", url: "/v1/channels/slack/channels", headers: auth(alice, ws), payload: { channels } });

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  const api = createSlackApi({ clientId: "1111.2222", clientSecret: "slack-client-secret-0123", baseUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}` });
  const vault = createVault(localKeyWrapper(parseKeyring(KEYS)));
  ingest = createIngestRegistry([slackEventsChannel({ signingSecret: SIGNING, api, vault })]);
  t = await setupTestApp();
  app = await buildApp({ config: { ...testConfig, SLACK_CLIENT_ID: "1111.2222", SLACK_CLIENT_SECRET: "slack-client-secret-0123", TOKEN_ENCRYPTION_KEYS: KEYS }, database: t.database, email: t.email, slackApi: api, ingest });
  alice = await t.createUser("alice@example.com");
  ws = (await app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: "acme", slug: "acme", issue_prefix: "ACME" } })).json().id;
  const start = await app.inject({ method: "POST", url: "/v1/channels/slack/install", headers: auth(alice, ws) });
  const cookie = start.cookies.find((c) => c.name === "__Host-tz_slack")!.value;
  await app.inject({ url: `/v1/channels/slack/oauth/callback?code=x&state=${new URL(start.json().url).searchParams.get("state")}`, headers: { ...auth(alice), cookie: `__Host-tz_slack=${cookie}` } });
  const res = await configure([
    { slack_channel_id: "C0TIME", enabled: true, endpoint_type: "customer", ingestion_mode: "time" },
    { slack_channel_id: "C0EMOJI", enabled: true, endpoint_type: "customer", ingestion_mode: "emoji", emoji: ":ticket:" },
  ]);
  expect(res.statusCode).toBe(200);
  expect(res.json().data.find((c: { slack_channel_id: string }) => c.slack_channel_id === "C0EMOJI").endpoint).toMatchObject({ ingestion_mode: "emoji", emoji: "ticket", emoji_customers: false });
});
afterAll(async () => { await app.close(); await t.teardown(); fake.closeAllConnections(); fake.close(); });

describe("time mode: same person ≤ 2 h, someone else ≤ 1 h, until the team replies", () => {
  const ts = { a: "", b: "", c: "", d: "" };
  it("groups messages into one issue within the windows", async () => {
    ts.a = at(0); await post("C0TIME", "U0HANK", "Export is broken", ts.a);
    ts.b = at(2 * H - 60); await post("C0TIME", "U0HANK", "Still broken", ts.b); // same person, 1 h 59 m
    ts.c = at(2 * H + 30 * 60); await post("C0TIME", "U0LISA", "Same for us", ts.c); // someone else, 31 m after the last
    const a = await issueOf("C0TIME", ts.a);
    expect(await issueOf("C0TIME", ts.b)).toBe(a);
    expect(await issueOf("C0TIME", ts.c)).toBe(a);
  });

  it("outside the window a new issue starts; someone else after 1 h too", async () => {
    ts.d = at(4 * H + 31 * 60); await post("C0TIME", "U0HANK", "New topic: SSO", ts.d); // Hank, 2 h 1 m after Lisa's message → other person > 1 h
    expect(await issueOf("C0TIME", ts.d)).not.toBe(await issueOf("C0TIME", ts.a));
  });

  it("a reply to a grouped (non-first) message attaches to its issue; a team reply there stops grouping", async () => {
    const reply = at(4 * H + 40 * 60);
    await post("C0TIME", "U0LISA", "More detail in thread", reply, { thread_ts: ts.c });
    expect(await issueOf("C0TIME", reply)).toBe(await issueOf("C0TIME", ts.a));
    const teamTs = at(4 * H + 45 * 60);
    await post("C0TIME", "U0MAYA", "We're on the SSO one", teamTs, { thread_ts: ts.d }); // the team answers in the SSO issue's thread
    const team = (await t.owner.query("SELECT direction, issue_id FROM messages WHERE external_id = $1", [`C0TIME:${teamTs}`])).rows[0];
    expect(team).toEqual({ direction: "out", issue_id: await issueOf("C0TIME", ts.d) });
    const next = at(4 * H + 50 * 60); // Hank 5 minutes later: would be within 2 h, but the team replied last
    await post("C0TIME", "U0HANK", "Another thing", next);
    expect(await issueOf("C0TIME", next)).not.toBe(await issueOf("C0TIME", ts.d));
  });

  it("the AI mode is refused (not available yet)", async () => {
    const res = await configure([{ slack_channel_id: "C0TIME", enabled: true, ingestion_mode: "ai" }]);
    expect(res.statusCode).toBe(422);
  });
});

describe("emoji mode: only messages someone reacts to with the configured emoji", () => {
  const msgTs = at(10 * H);
  it("a customer message alone creates nothing; wrong emoji, customers (by default) and bots do nothing", async () => {
    await post("C0EMOJI", "U0HANK", "Please help with invoices", msgTs);
    expect(await issueOf("C0EMOJI", msgTs)).toBeUndefined();
    const react = (user: string, reaction: string, extra: Record<string, unknown> = {}) => event({ type: "reaction_added", user, reaction, item: { type: "message", channel: "C0EMOJI", ts: msgTs }, item_user: "U0HANK", ...extra });
    await react("U0MAYA", "eyes");
    await react("U0HANK", "ticket"); // customers may not, unless enabled
    await react("U0NOBODY", "ticket");
    expect(await issueOf("C0EMOJI", msgTs)).toBeUndefined();
  });

  it("a teammate's :ticket: turns the stored message into an issue, once; replies to it then attach", async () => {
    const react = () => event({ type: "reaction_added", user: "U0MAYA", reaction: "ticket::skin-tone-2", item: { type: "message", channel: "C0EMOJI", ts: msgTs }, item_user: "U0HANK" });
    await react();
    const issue = await issueOf("C0EMOJI", msgTs);
    expect(issue).toMatch(/^iss_/);
    expect((await t.owner.query("SELECT title FROM issues WHERE id = $1", [issue])).rows[0].title).toBe("Please help with invoices");
    await react();
    expect(Number((await t.owner.query("SELECT count(*)::int AS n FROM messages WHERE external_id = $1", [`C0EMOJI:${msgTs}`])).rows[0].n)).toBe(1);
    const reply = at(10 * H + 60);
    await post("C0EMOJI", "U0HANK", "Any news?", reply, { thread_ts: msgTs });
    expect(await issueOf("C0EMOJI", reply)).toBe(issue);
  });

  it("replies to un-reacted messages and reactions on team messages do nothing; customers can react when enabled", async () => {
    const lone = at(11 * H);
    await post("C0EMOJI", "U0LISA", "Unrelated", lone);
    await post("C0EMOJI", "U0LISA", "reply", at(11 * H + 10), { thread_ts: lone });
    expect(Number((await t.owner.query("SELECT count(*)::int AS n FROM messages WHERE external_id LIKE 'C0EMOJI:%'")).rows[0].n)).toBe(2); // the reacted message + its reply
    const teamMsg = at(11 * H + 20);
    await post("C0EMOJI", "U0MAYA", "Team note", teamMsg);
    await event({ type: "reaction_added", user: "U0MAYA", reaction: "ticket", item: { type: "message", channel: "C0EMOJI", ts: teamMsg }, item_user: "U0MAYA" });
    expect(await issueOf("C0EMOJI", teamMsg)).toBeUndefined();
    expect((await configure([{ slack_channel_id: "C0EMOJI", enabled: true, emoji_customers: true }])).statusCode).toBe(200);
    await event({ type: "reaction_added", user: "U0LISA", reaction: "ticket", item: { type: "message", channel: "C0EMOJI", ts: lone }, item_user: "U0LISA" });
    expect(await issueOf("C0EMOJI", lone)).toMatch(/^iss_/);
  });

  it("rejects invalid emoji names", async () => {
    expect((await configure([{ slack_channel_id: "C0EMOJI", enabled: true, emoji: "<script>" }])).statusCode).toBe(422);
  });
});
