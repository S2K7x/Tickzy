import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHmac, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../app.ts";
import { newId } from "@tickzy/shared";
import { schema, withWorkspace } from "@tickzy/db";
import { eq } from "drizzle-orm";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { createSlackApi } from "../../lib/slack-api.ts";
import { createVault, localKeyWrapper, parseKeyring } from "../../lib/vault.ts";
import { createIngestRegistry } from "../ingest/channel.ts";
import { processInboundEvent } from "../ingest/processor.ts";
import { slackEventsChannel } from "./events-channel.ts";
import { splitIssue, turnAfterSplit } from "../issues/split.ts";

/** T-305b-2c-1 (ADR-054): splitting Slack threads off an issue, end to end through signed events and the API. */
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
      { id: "C0TIME", name: "time-mode", is_member: true, is_ext_shared: true }] });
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
  ]);
  expect(res.statusCode).toBe(200);
});
afterAll(async () => { await app.close(); await t.teardown(); fake.closeAllConnections(); fake.close(); });

const api = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown, user = alice, workspace = ws) =>
  app.inject({ method, url, headers: auth(user, workspace), ...(payload ? { payload: payload as object } : {}) });
const q = async (text: string, params: unknown[] = []) => (await t.owner.query(text, params)).rows;
const split = (issue: string, threads: string[], title?: string) => api("POST", `/v1/issues/${issue}/split`, { threads, ...(title ? { title } : {}) });
const msgId = async (ts: string) => (await q("SELECT id FROM messages WHERE external_id = $1", [`C0TIME:${ts}`]))[0]!.id as string;
const targets = async (issue: string) => q("SELECT metric, state, started_at, finished_at, due_at FROM sla_targets WHERE issue_id = $1 ORDER BY created_at, id", [issue]);
const say = async (user: string, text: string, seconds: number, thread?: string) => { const ts = at(seconds); await post("C0TIME", user, text, ts, thread ? { thread_ts: thread } : {}); return ts; };
/** Each scenario starts far from the previous one, so its first message opens a new issue. */
let base = 0;
const fresh = () => (base += 100 * H);

describe("turnAfterSplit", () => {
  it("moves the turn only when the last word changed sides and the status had followed it", () => {
    expect(turnAfterSplit("waiting_on_customer", "out", "in")).toBe("waiting_on_us");
    expect(turnAfterSplit("waiting_on_us", "in", "out")).toBe("waiting_on_customer");
    expect(turnAfterSplit("waiting_on_customer", "in", "in")).toBeNull(); // someone chose it
    for (const s of ["triage", "blocked", "resolved", "ignored"] as const) { expect(turnAfterSplit(s, "out", "in")).toBeNull(); expect(turnAfterSplit(s, "in", "out")).toBeNull(); }
  });
});

describe("splitting grouped Slack threads (FR-3.6, ADR-054)", () => {
  it("lists the threads and moves one, with its replies, to a new issue in its own Slack thread", async () => {
    const b = fresh();
    const export1 = await say("U0HANK", "Export is broken", b);
    const sso = await say("U0LISA", "Hi team\nSSO login loops", b + 600);
    const ssoReply = await say("U0HANK", "Same here", b + 700, sso);
    const more = await say("U0HANK", "It is the CSV export", b + 800, export1);
    const issue = (await issueOf("C0TIME", export1))!;
    expect(await issueOf("C0TIME", ssoReply)).toBe(issue);
    const account = (await api("POST", "/v1/accounts", { name: "Globex" })).json().id;
    await api("PATCH", `/v1/issues/${issue}`, { account_id: account, priority: "high" });

    const threads = (await api("GET", `/v1/issues/${issue}/threads`)).json().data;
    expect(threads).toMatchObject([
      { message_id: await msgId(export1), author: "Hank", text: "Export is broken", messages: 2, stays: "first" },
      { message_id: await msgId(sso), author: "Lisa", messages: 2, stays: null },
    ]);
    const before = (await q("SELECT version, last_customer_message_at FROM issues WHERE id = $1", [issue]))[0]!;
    const res = await split(issue, [await msgId(sso)]);
    expect(res.statusCode, res.body).toBe(201);
    const created = res.json().issue;
    expect(created).toMatchObject({ title: "SSO login loops", channel: "slack", priority: "high", account: { id: account }, requester: { name: "Lisa" }, status: { category: "triage" }, assignee: null });
    expect(res.json().original).toMatchObject({ id: issue, version: before.version + 1, status: { category: "triage" } });

    // Whole threads moved; the rest stayed.
    expect(await issueOf("C0TIME", sso)).toBe(created.id);
    expect(await issueOf("C0TIME", ssoReply)).toBe(created.id);
    expect(await issueOf("C0TIME", more)).toBe(issue);
    // Replies from Tickzy now go to the SSO thread: the new conversation's key in the same channel.
    const convs = await q("SELECT DISTINCT c.id, c.external_thread_key, c.endpoint_id, c.last_message_at, m.issue_id FROM conversations c JOIN messages m ON m.conversation_id = c.id WHERE m.issue_id = ANY($1)", [[issue, created.id]]);
    const of = (i: string) => convs.find((c) => c.issue_id === i)!;
    expect(convs).toHaveLength(2);
    expect(of(created.id).external_thread_key).toBe(sso);
    expect(of(created.id).endpoint_id).toBe(of(issue).endpoint_id);
    // Ages and timestamps are the messages' own.
    const time = async (ts: string) => (await q("SELECT created_at FROM messages WHERE external_id = $1", [`C0TIME:${ts}`]))[0]!.created_at as Date;
    expect(created.created_at).toBe((await time(sso)).toISOString());
    expect(of(created.id).last_message_at).toEqual(await time(ssoReply));
    expect(of(issue).last_message_at).toEqual(await time(more));
    expect((await q("SELECT last_customer_message_at AS at FROM issues WHERE id = $1", [created.id]))[0]!.at).toEqual(await time(ssoReply));
    expect((await q("SELECT last_customer_message_at AS at FROM issues WHERE id = $1", [issue]))[0]!.at).toEqual(await time(more));
    // Both timelines say so; the new issue is announced like any other, the original refreshes.
    const events = async (i: string) => (await api("GET", `/v1/issues/${i}/timeline`)).json().data.filter((x: { kind: string }) => x.kind === "event").map((x: { event: unknown }) => x.event);
    expect(await events(created.id)).toContainEqual(expect.objectContaining({ type: "issue.split_from", actor: { type: "user", id: alice }, data: expect.objectContaining({ issue_id: issue, messages: 2 }) }));
    expect(await events(issue)).toContainEqual(expect.objectContaining({ type: "issue.split_to", data: { issue_id: created.id, key: created.key, messages: 2 } }));
    expect(await q("SELECT 1 FROM outbox WHERE type = 'issue.created' AND payload->>'issue_id' = $1", [created.id])).toHaveLength(1);
    expect(await q("SELECT 1 FROM outbox WHERE type = 'issue.updated' AND payload->>'issue_id' = $1 AND payload->'fields' ? 'messages'", [issue])).toHaveLength(1);

    // Later replies in Slack follow their thread, on both issues.
    const late = await say("U0LISA", "Any news on SSO?", b + 900, sso);
    const late2 = await say("U0HANK", "And the export?", b + 950, export1);
    expect(await issueOf("C0TIME", late)).toBe(created.id);
    expect(await issueOf("C0TIME", late2)).toBe(issue);
    // One thread each: nothing left to split; the same request again is refused.
    expect((await api("GET", `/v1/issues/${created.id}/threads`)).json().data).toMatchObject([{ stays: "first", messages: 3 }]);
    expect((await split(issue, [await msgId(sso)])).statusCode).toBe(422);
  });

  it("an undelivered reply does not count on the original; one sent again counts from then (ADR-057)", async () => {
    for (const again of [false, true]) {
      const b = fresh();
      const [one, two] = [await say("U0HANK", "One", b), await say("U0LISA", "Two", b + 60)];
      const issue = (await issueOf("C0TIME", one))!;
      const reply = (await api("POST", `/v1/issues/${issue}/messages`, { body: "Looking", visibility: "public" })).json().id as string;
      const retried = new Date(Date.now() + 60_000).toISOString();
      if (again) await q("UPDATE messages SET delivery_state = 'sent', meta = meta || jsonb_build_object('retried_at', $2::text) WHERE id = $1", [reply, retried]);
      else await q("UPDATE messages SET delivery_state = 'failed' WHERE id = $1", [reply]);
      expect((await split(issue, [await msgId(two)])).statusCode).toBe(201);
      const [row] = await q("SELECT first_response_at AS f, last_team_message_at AS l FROM issues WHERE id = $1", [issue]);
      const expected = again ? new Date(retried) : null;
      expect(row).toEqual({ f: expected, l: expected });
    }
  });

  it("several threads move together; a title can be given", async () => {
    const b = fresh();
    const [a, c, d] = [await say("U0HANK", "One", b), await say("U0HANK", "Two", b + 60), await say("U0HANK", "Three", b + 120)];
    const issue = (await issueOf("C0TIME", a))!;
    const res = await split(issue, [await msgId(d), await msgId(c)], "  Two and three  ");
    expect(res.statusCode).toBe(201);
    expect(res.json().issue.title).toBe("Two and three");
    expect(await issueOf("C0TIME", c)).toBe(res.json().issue.id);
    expect(await issueOf("C0TIME", d)).toBe(res.json().issue.id);
    expect((await q("SELECT external_thread_key AS k FROM conversations c JOIN messages m ON m.conversation_id = c.id WHERE m.id = $1", [await msgId(d)]))[0]!.k).toBe(c); // the oldest one
    // ... and the new issue can be split again.
    expect((await split(res.json().issue.id, [await msgId(d)])).statusCode).toBe(201);
  });

  it("refuses the first thread, replies, notes, unknown ids, other workspaces' ids, and closed issues — changing nothing", async () => {
    const b = fresh();
    const a = await say("U0HANK", "First", b);
    const c = await say("U0HANK", "Second", b + 60);
    const reply = await say("U0HANK", "Reply", b + 70, c);
    const issue = (await issueOf("C0TIME", a))!;
    const note = (await api("POST", `/v1/issues/${issue}/messages`, { body: "note", visibility: "internal" })).json().id;
    // A note written in Slack's triage thread carries a Slack thread too: it is not one of the customer's threads.
    await q("UPDATE messages SET source = 'slack', external_id = 'C0TRIAGE:5.000001', meta = '{\"slack_thread_ts\": \"5.000001\"}' WHERE id = $1", [note]);
    expect((await api("GET", `/v1/issues/${issue}/threads`)).json().data).toHaveLength(2);
    for (const id of [await msgId(a), await msgId(reply), note, newId("message")]) {
      expect((await split(issue, [id])).statusCode, id).toBe(422);
      expect((await split(issue, [await msgId(c), id])).statusCode, id).toBe(422);
    }
    expect((await split(issue, [])).statusCode).toBe(422);
    expect((await api("POST", `/v1/issues/${issue}/split`, { threads: [await msgId(c)], title: " " })).statusCode).toBe(422);
    const bob = await t.createUser("bob@example.com");
    const otherWs = (await app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(bob), payload: { name: "other", slug: "other", issue_prefix: "OTH" } })).json().id;
    expect((await api("POST", `/v1/issues/${issue}/split`, { threads: [await msgId(c)] }, bob, otherWs)).statusCode).toBe(404);
    expect((await api("GET", `/v1/issues/${issue}/threads`, undefined, bob, otherWs)).statusCode).toBe(404);
    const viewer = await t.createUser("viewer@example.com");
    await q("INSERT INTO memberships (id, workspace_id, user_id, role, status) VALUES ($1, $2, $3, 'viewer', 'active')", [newId("membership"), ws, viewer]);
    expect((await api("GET", `/v1/issues/${issue}/threads`, undefined, viewer)).statusCode).toBe(200);
    expect((await api("POST", `/v1/issues/${issue}/split`, { threads: [await msgId(c)] }, viewer)).statusCode).toBe(403);
    expect((await api("PATCH", `/v1/issues/${issue}`, { status: "closed" })).statusCode).toBe(200);
    expect((await split(issue, [await msgId(c)])).statusCode).toBe(409);
    expect(await issueOf("C0TIME", c)).toBe(issue);
    expect(await q("SELECT 1 FROM issue_events WHERE issue_id = $1 AND type LIKE 'issue.split%'", [issue])).toHaveLength(0);
  });

  it("a thread whose first message was deleted, or that began on an earlier issue, stays", async () => {
    const b = fresh();
    const a = await say("U0HANK", "Alpha", b);
    const c = await say("U0HANK", "Beta", b + 60);
    await say("U0HANK", "Beta detail", b + 70, c);
    const issue = (await issueOf("C0TIME", a))!;
    await event({ type: "message", subtype: "message_deleted", channel: "C0TIME", deleted_ts: c });
    expect((await api("GET", `/v1/issues/${issue}/threads`)).json().data).toMatchObject([{ stays: "first" }, { stays: "deleted", messages: 1 }]);
    expect((await split(issue, [await msgId(c)])).statusCode).toBe(422);

    // After closing, replies in both threads land on the follow-up; neither thread started there.
    await api("PATCH", `/v1/issues/${issue}`, { status: "closed" });
    const again = await say("U0HANK", "Alpha again", b + 200, a);
    await say("U0HANK", "Beta again", b + 210, c);
    const followUp = (await issueOf("C0TIME", again))!;
    expect(followUp).not.toBe(issue);
    const data = (await api("GET", `/v1/issues/${followUp}/threads`)).json().data;
    expect(data.map((x: { stays: string }) => x.stays)).toEqual(["first", "started_elsewhere"]);
    expect((await split(followUp, [data[1].message_id])).statusCode).toBe(422);
  });

  it("a Slack reply arriving during the split waits and follows its thread", async () => {
    const b = fresh();
    const a = await say("U0HANK", "Quiet", b);
    const c = await say("U0HANK", "Busy", b + 60);
    const issue = (await issueOf("C0TIME", a))!;
    const root = await msgId(c);
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let done!: () => void;
    const splitDone = new Promise<void>((r) => (done = r));
    const splitting = withWorkspace(t.database.db, { workspaceId: ws }, async (tx) => {
      const r = await splitIssue(tx, ws, { type: "user", id: alice }, issue, { threads: [root] }, "ACME");
      done();
      await hold;
      return r.issue.id;
    });
    await splitDone;
    const replyTs = at(b + 90);
    const reply = post("C0TIME", "U0HANK", "Right now", replyTs, { thread_ts: c });
    await new Promise((r) => setTimeout(r, 300));
    expect(await issueOf("C0TIME", replyTs)).toBeUndefined(); // waiting
    release();
    const newIssue = await splitting;
    await reply;
    expect(await issueOf("C0TIME", replyTs)).toBe(newIssue);
  });
});

describe("whose turn it is and SLA timers after a split", () => {
  beforeAll(async () => {
    const res = await api("POST", "/v1/sla/policies", { name: "All", targets: { first_response: { minutes: 60 }, next_response: { minutes: 60 }, resolution: { minutes: 600 } } });
    expect(res.statusCode, res.body).toBe(201);
  });

  it("the team answered only the thread that moves: the first customer is owed a first response again", async () => {
    const b = fresh();
    const a = await say("U0HANK", "Nobody answered me", b);
    const c = await say("U0LISA", "Quick question", b + 60);
    const answer = await say("U0MAYA", "Here you go", b + 120, c);
    const issue = (await issueOf("C0TIME", a))!;
    expect((await api("GET", `/v1/issues/${issue}`)).json()).toMatchObject({ status: { category: "waiting_on_customer" } });
    const [answered] = await q("SELECT created_at FROM messages WHERE external_id = $1", [`C0TIME:${answer}`]);
    const res = await split(issue, [await msgId(c)]);
    expect(res.statusCode, res.body).toBe(201);
    const { issue: created, original } = res.json();
    // New issue: replayed at the real times — answered, waiting on the customer, first response met.
    expect(created).toMatchObject({ status: { category: "waiting_on_customer" }, first_response_at: answered!.created_at.toISOString() });
    const mine = await targets(created.id);
    expect(mine.find((x) => x.metric === "first_response")).toMatchObject({ state: "achieved", finished_at: answered!.created_at });
    expect(mine.find((x) => x.metric === "resolution")).toMatchObject({ state: "paused" }); // the default while waiting on the customer
    // Original: nobody answered, our turn, the clock counts from the start.
    expect(original).toMatchObject({ status: { category: "waiting_on_us" }, first_response_at: null });
    const first = (await targets(issue)).filter((x) => x.metric === "first_response");
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ state: "running", finished_at: null });
    expect(first[0]!.due_at.getTime() - first[0]!.started_at.getTime()).toBe(60 * 60_000);
    expect((await q("SELECT last_team_message_at AS at FROM issues WHERE id = $1", [issue]))[0]!.at).toBeNull();
    const ev = (await q("SELECT data, actor_type FROM issue_events WHERE issue_id = $1 AND type = 'issue.status_changed' ORDER BY id DESC LIMIT 1", [issue]))[0]!;
    expect(ev).toMatchObject({ actor_type: "system", data: { reason: "split", to: { category: "waiting_on_us" } } });
  });

  it("a customer who already waited too long shows as breached on the new issue at once", async () => {
    const b = fresh();
    const a = await say("U0HANK", "Answered in time", b);
    const c = await say("U0LISA", "Overlooked", b + 60);
    const issue = (await issueOf("C0TIME", a))!;
    await q("UPDATE messages SET created_at = created_at - interval '3 hours' WHERE issue_id = $1", [issue]);
    const created = (await split(issue, [await msgId(c)])).json().issue;
    expect(Date.now() - Date.parse(created.created_at)).toBeGreaterThan(2.9 * H * 1000);
    const first = (await targets(created.id)).find((x) => x.metric === "first_response")!;
    expect(first.due_at.getTime()).toBeLessThan(Date.now()); // due in the past: the checker announces it within 30 s
    expect((await api("GET", "/v1/issues?sla=breaching")).json().data.map((i: { id: string }) => i.id)).toContain(created.id);
  });

  it("the thread that made it our turn leaves: back to waiting on the customer, next response canceled", async () => {
    const b = fresh();
    const a = await say("U0HANK", "Topic A", b);
    const c = await say("U0LISA", "Topic B", b + 60);
    await say("U0MAYA", "Answer to A", b + 120, a);
    await say("U0LISA", "B is still open", b + 180, c);
    const issue = (await issueOf("C0TIME", a))!;
    expect((await api("GET", `/v1/issues/${issue}`)).json().status.category).toBe("waiting_on_us");
    const { issue: created, original } = (await split(issue, [await msgId(c)])).json();
    expect(original).toMatchObject({ status: { category: "waiting_on_customer" } });
    expect(original.first_response_at).not.toBeNull();
    const [asked] = await q("SELECT created_at FROM messages WHERE external_id = $1", [`C0TIME:${a}`]);
    expect((await q("SELECT last_customer_message_at AS at FROM issues WHERE id = $1", [issue]))[0]!.at).toEqual(asked!.created_at);
    expect((await targets(issue)).find((x) => x.metric === "next_response")).toMatchObject({ state: "canceled" });
    expect((await targets(issue)).find((x) => x.metric === "first_response")).toMatchObject({ state: "achieved" });
    expect(created).toMatchObject({ status: { category: "triage" }, first_response_at: null });
    expect((await targets(created.id)).map((x) => [x.metric, x.state]).sort()).toEqual([["first_response", "running"], ["resolution", "running"]]);
  });

  it("a status somebody chose, and a resolved issue, keep it", async () => {
    const b = fresh();
    const a = await say("U0HANK", "Topic A", b);
    const c = await say("U0LISA", "Topic B", b + 60);
    await say("U0MAYA", "Answer to B", b + 120, c);
    const issue = (await issueOf("C0TIME", a))!;
    await api("PATCH", `/v1/issues/${issue}`, { status: "resolved" });
    const timers = await targets(issue);
    const { original } = (await split(issue, [await msgId(c)])).json();
    expect(original.status.category).toBe("resolved");
    expect(await targets(issue)).toEqual(timers);
    const [moved] = await withWorkspace(t.database.db, { workspaceId: ws }, (tx) => tx.select().from(schema.messages).where(eq(schema.messages.externalId, `C0TIME:${c}`)));
    expect(moved!.issueId).not.toBe(issue);
  });
});
