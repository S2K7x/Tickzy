import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { newId } from "@tickzy/shared";
import { schema, withWorkspace } from "@tickzy/db";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../app.ts";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { createSlackApi, type SlackApi } from "../../lib/slack-api.ts";
import { createVault, localKeyWrapper, parseKeyring, type Vault } from "../../lib/vault.ts";
import { runSlaChecks } from "../sla/checker.ts";
import { changeStatus } from "../issues/domain.ts";
import { postTriageThread } from "../slack/triage.ts";
import { registerConsumers, NOTIFY_QUEUE, NOTIFY_SLACK_QUEUE, SLACK_SLA_NOTICE_QUEUE, type OutboxJob } from "../../jobs/consumers.ts";
import { notifySlaEvent } from "./service.ts";
import { postSlaThreadNotice, sendNotificationDm } from "./slack.ts";

// T-402b-3b (ADR-049): SLA notifications as Slack DMs to each recipient's own Slack account, and one notice per
// announcement in the issue's triage thread. Real checker, notify consumer and Slack consumers; a fake Slack Web API.
const CLIENT_ID = "1111.2222";
const KEYS = `k1:${randomBytes(32).toString("base64")}`;
const BOT_TOKEN = ["xoxb", "1", "2", randomBytes(8).toString("hex")].join("-");
const TEAM = "T0ACME";
const ORIGIN = "http://localhost:5173";
const M = 60_000;

const channelInfo: Record<string, Record<string, unknown>> = { C0TRIAGE: { id: "C0TRIAGE", is_member: true, is_shared: false, is_ext_shared: false } };
/** Slack accounts by email. Bob's is in another org (Slack Connect), so he gets no DM. */
const SLACK_USERS: Record<string, Record<string, unknown>> = {
  "alice@example.com": { id: "U0ALICE", team_id: TEAM, profile: { email: "alice@example.com" } },
  "bob@example.com": { id: "U0BOB", team_id: "T0OTHERORG", profile: { email: "bob@example.com" } },
  "dora@example.com": { id: "U0DORA", team_id: TEAM, deleted: true, profile: { email: "dora@example.com" } },
};
const posts: Record<string, unknown>[] = [];
let postMode: "ok" | "ratelimited" | "messages_tab_disabled" = "ok";
const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const url = new URL(req.url!, "http://x");
    const method = url.pathname.replace("/api/", "");
    const send = (j: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    if (method === "oauth.v2.access") return send({ ok: true, access_token: BOT_TOKEN, token_type: "bot", scope: "chat:write", bot_user_id: "U0TICKZY", app_id: "A0APP", team: { id: TEAM, name: "Acme" } });
    if (req.headers.authorization !== `Bearer ${BOT_TOKEN}`) return send({ ok: false, error: "invalid_auth" });
    if (method === "conversations.list") return send({ ok: true, response_metadata: { next_cursor: "" }, channels: [{ id: "C0TRIAGE", name: "support-triage", is_member: true, is_private: true }] });
    if (method === "conversations.info") { const c = channelInfo[url.searchParams.get("channel") ?? ""]; return send(c ? { ok: true, channel: c } : { ok: false, error: "channel_not_found" }); }
    if (method === "users.lookupByEmail") { const u = SLACK_USERS[url.searchParams.get("email") ?? ""]; return send(u ? { ok: true, user: u } : { ok: false, error: "users_not_found" }); }
    if (method === "chat.postMessage") {
      const b = JSON.parse(raw);
      if (String(b.channel).startsWith("U") && postMode === "ratelimited") { res.writeHead(429, { "retry-after": "2" }); return res.end(); }
      if (String(b.channel).startsWith("U") && postMode === "messages_tab_disabled") return send({ ok: false, error: "messages_tab_disabled" });
      posts.push(b);
      return send({ ok: true, channel: b.channel, ts: `1800000002.${String(posts.length).padStart(6, "0")}` });
    }
    send({ ok: false, error: "unknown_method" });
  });
});

let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance;
let slackApi: SlackApi; let vault: Vault;
let alice: string; let bob: string; let vera: string; let dora: string;
let ws: string; let otherWs: string;
const mem: Record<string, string> = {};
const handlers: Record<string, (job: { data: OutboxJob; retryCount: number }) => Promise<void>> = {};
let lastOutbox = 0;
const deps = () => ({ db: t.database.db, api: slackApi, vault, appOrigin: ORIGIN });
const api = (method: "GET" | "POST" | "PATCH", url: string, u: string, payload?: unknown, w = ws) =>
  app.inject({ method, url, headers: auth(u, w), ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
const inWs = <T>(fn: (tx: Parameters<Parameters<typeof withWorkspace>[2]>[0]) => Promise<T>, w = ws) => withWorkspace(t.database.db, { workspaceId: w }, fn);
const maxOutbox = async () => Number((await t.owner.query<{ m: string }>("SELECT coalesce(max(id), 0) AS m FROM outbox")).rows[0]!.m);
type Row = { id: string; workspace_id: string; type: string; payload: Record<string, unknown> };
const outbox = async (from: number, types: string[]) => (await t.owner.query("SELECT id, workspace_id, type, payload FROM outbox WHERE id > $1 AND type = ANY($2) ORDER BY id", [from, types])).rows as Row[];
const job = (r: Row) => ({ data: { event_id: Number(r.id), workspace_id: r.workspace_id, type: r.type, payload: r.payload, created_at: "" }, retryCount: 0 });

/** Runs the SLA announcements and the resulting notification.created through the real consumers (as pg-boss would). */
async function deliver(from = lastOutbox): Promise<void> {
  for (const r of await outbox(from, ["sla.warning", "sla.breached"])) {
    await notifySlaEvent(t.database.db, { workspaceId: r.workspace_id, type: r.type, payload: r.payload });
    await handlers[SLACK_SLA_NOTICE_QUEUE]!(job(r));
  }
  for (const r of await outbox(from, ["notification.created"])) await handlers[NOTIFY_SLACK_QUEUE]!(job(r));
  lastOutbox = await maxOutbox();
}
const create = async (title: string, extra: Record<string, unknown> = {}, w = ws) => {
  const res = await api("POST", "/v1/issues", alice, { title, priority: "urgent", ...extra }, w);
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; key: string };
};
/** Warned at 5 min (50 %) and breached at 10 min by the real checker. */
async function warnAndBreach(): Promise<void> {
  const start = Date.now();
  await runSlaChecks(t.database.db, new Date(start + 6 * M));
  await deliver();
  await runSlaChecks(t.database.db, new Date(start + 11 * M));
  await deliver();
}
const dmsTo = (user: string) => posts.filter((p) => p.channel === user);
const threadPosts = () => posts.filter((p) => p.channel === "C0TRIAGE" && p.thread_ts);

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  slackApi = createSlackApi({ clientId: CLIENT_ID, clientSecret: "slack-client-secret-0123", baseUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}` });
  vault = createVault(localKeyWrapper(parseKeyring(KEYS)));
  t = await setupTestApp();
  app = await buildApp({ config: { ...testConfig, SLACK_CLIENT_ID: CLIENT_ID, SLACK_CLIENT_SECRET: "slack-client-secret-0123", TOKEN_ENCRYPTION_KEYS: KEYS }, database: t.database, email: t.email, slackApi });
  [alice, bob, vera, dora] = await Promise.all(["alice", "bob", "vera", "dora"].map((n) => t.createUser(`${n}@example.com`))) as [string, string, string, string];
  const mk = async (slug: string, prefix: string) => (await app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: slug, slug, issue_prefix: prefix } })).json().id as string;
  ws = await mk("acme", "ACME");
  otherWs = await mk("other", "OTH");
  await inWs(async (tx) => {
    await tx.insert(schema.memberships).values([
      { id: newId("membership"), workspaceId: ws, userId: bob, role: "agent" },
      { id: newId("membership"), workspaceId: ws, userId: vera, role: "viewer" },
      { id: newId("membership"), workspaceId: ws, userId: dora, role: "agent" },
    ]);
    for (const m of await tx.select().from(schema.memberships)) mem[m.userId] = m.id;
  });
  for (const w of [ws, otherWs]) {
    expect((await api("POST", "/v1/sla/policies", alice, { name: "Urgent", conditions: { priority: ["urgent"] }, targets: { first_response: { minutes: 10 } }, warn_percent: 50 }, w)).statusCode).toBe(201);
  }
  // Slack connected in `acme` only, with a triage channel.
  const start = await app.inject({ method: "POST", url: "/v1/channels/slack/install", headers: auth(alice, ws) });
  const cookie = start.cookies.find((c) => c.name === "__Host-tz_slack")!.value;
  await app.inject({ url: `/v1/channels/slack/oauth/callback?code=x&state=${new URL(start.json().url).searchParams.get("state")}`, headers: { ...auth(alice), cookie: `__Host-tz_slack=${cookie}` } });
  expect((await api("PATCH", "/v1/channels/slack/channels", alice, { channels: [{ slack_channel_id: "C0TRIAGE", enabled: true, endpoint_type: "triage" }] })).statusCode).toBe(200);

  const queue = { work: async (name: string, fn: never) => { handlers[name] = fn; }, send: async () => null };
  const { subscriptions, start: startConsumers } = registerConsumers({ database: t.database, queue: queue as never, channels: {} as never, slack: { api: slackApi, vault, appOrigin: ORIGIN }, log: () => undefined });
  await startConsumers();
  expect(subscriptions.queuesFor("notification.created")).toContain(NOTIFY_SLACK_QUEUE);
  expect(subscriptions.queuesFor("sla.breached")).toContain(SLACK_SLA_NOTICE_QUEUE);
  expect(subscriptions.queuesFor("sla.warning")).toContain(SLACK_SLA_NOTICE_QUEUE);
  lastOutbox = await maxOutbox();
});
afterAll(async () => { await app.close(); await t.teardown(); fake.closeAllConnections(); fake.close(); });
beforeEach(() => { posts.length = 0; postMode = "ok"; });

describe("SLA notifications in Slack (FR-5.4)", () => {
  it("DMs each recipient's own Slack account once: headline, escaped title, issue and settings links", async () => {
    const issue = await create("Checkout <!channel> & *down*", { assignee_membership_id: mem[alice] });
    await warnAndBreach();
    const dms = dmsTo("U0ALICE");
    expect(dms).toHaveLength(2);
    expect(String(dms[0]!.text)).toMatch(/^\*SLA due soon · first response\* — /);
    const breach = String(dms[1]!.text);
    expect(breach).toContain(`*SLA breached · first response* — <${ORIGIN}/inbox?issue=${issue.id}|${issue.key}> Checkout &lt;!channel&gt; &amp; *down*`);
    expect(breach).toMatch(/The first response target was due \d{4}-\d\d-\d\d \d\d:\d\d UTC\./);
    expect(breach).toContain(`<${ORIGIN}/settings/notifications|Settings › Notifications>`);
    expect(dms.every((d) => d.unfurl_links === false && d.thread_ts === undefined)).toBe(true);
    const rows = await withWorkspace(t.database.db, { workspaceId: ws, userId: alice }, (tx) => tx.select().from(schema.notifications).where(eq(schema.notifications.issueId, issue.id)));
    expect(rows.every((n) => n.slackSentAt)).toBe(true);
    // At-least-once queue: replaying every job sends nothing more.
    await deliver(0);
    expect(dmsTo("U0ALICE")).toHaveLength(2);
  });

  it("unassigned → only people with a Slack account in the connected workspace: not another org's, not deleted, never viewers", async () => {
    await create("Nobody owns this");
    await create("Elsewhere", {}, otherWs); // no Slack in that workspace
    await warnAndBreach();
    expect(dmsTo("U0ALICE")).toHaveLength(2);
    expect(posts.filter((p) => String(p.channel).startsWith("U") && p.channel !== "U0ALICE")).toEqual([]); // bob (other org), dora (deleted), vera (viewer)
    const asBob = await withWorkspace(t.database.db, { workspaceId: ws, userId: bob }, (tx) => tx.select().from(schema.notifications));
    const [n] = asBob;
    expect(await sendNotificationDm(deps(), { workspaceId: ws, notificationId: n!.id, userId: bob })).toBe("no_slack_user");
    const asDora = await withWorkspace(t.database.db, { workspaceId: ws, userId: dora }, (tx) => tx.select().from(schema.notifications));
    expect(await sendNotificationDm(deps(), { workspaceId: ws, notificationId: asDora[0]!.id, userId: dora })).toBe("no_slack_user");
    const asOther = await withWorkspace(t.database.db, { workspaceId: otherWs, userId: alice }, (tx) => tx.select().from(schema.notifications));
    expect(asOther.length).toBe(2);
    expect(await sendNotificationDm(deps(), { workspaceId: otherWs, notificationId: asOther[0]!.id, userId: alice })).toBe("no_slack");
  });

  it("never DMs a bot account or an account whose address differs; nothing is claimed until a real person is found", async () => {
    const issue = await create("Who is this", { assignee_membership_id: mem[alice] });
    await runSlaChecks(t.database.db, new Date(Date.now() + 6 * M));
    for (const r of await outbox(lastOutbox, ["sla.warning"])) await notifySlaEvent(t.database.db, { workspaceId: r.workspace_id, type: r.type, payload: r.payload });
    lastOutbox = await maxOutbox();
    const [n] = await withWorkspace(t.database.db, { workspaceId: ws, userId: alice }, (tx) => tx.select().from(schema.notifications).where(eq(schema.notifications.issueId, issue.id)));
    const dm = { workspaceId: ws, notificationId: n!.id, userId: alice };
    const real = SLACK_USERS["alice@example.com"]!;
    try {
      SLACK_USERS["alice@example.com"] = { ...real, is_bot: true };
      expect(await sendNotificationDm(deps(), dm)).toBe("no_slack_user");
      SLACK_USERS["alice@example.com"] = { ...real, profile: { email: "someone-else@example.com" } };
      expect(await sendNotificationDm(deps(), dm)).toBe("no_slack_user");
      SLACK_USERS["alice@example.com"] = { ...real, is_stranger: true };
      expect(await sendNotificationDm(deps(), dm)).toBe("no_slack_user");
    } finally { SLACK_USERS["alice@example.com"] = real; }
    expect(posts).toEqual([]);
    expect(await sendNotificationDm(deps(), dm)).toBe("sent");
    expect(dmsTo("U0ALICE")).toHaveLength(1);
  });

  it("a member turns Slack messages off and on, independently of email; in-app continues", async () => {
    expect((await api("GET", "/v1/notification-preferences", alice)).json()).toEqual({ email_sla: true, slack_sla: true, email: "alice@example.com", slack_connected: true });
    expect((await api("GET", "/v1/notification-preferences", alice, undefined, otherWs)).json()).toMatchObject({ slack_connected: false });
    expect((await api("PATCH", "/v1/notification-preferences", alice, { slack_sla: false })).json()).toEqual({ email_sla: true, slack_sla: false, email: "alice@example.com", slack_connected: true });
    expect((await api("GET", "/v1/notification-preferences", bob)).json()).toMatchObject({ slack_sla: true }); // personal
    const issue = await create("Alice opted out of Slack", { assignee_membership_id: mem[alice] });
    await warnAndBreach();
    expect(dmsTo("U0ALICE")).toEqual([]);
    const inApp = (await api("GET", "/v1/notifications", alice)).json() as { data: { issue: { id: string } }[] };
    expect(inApp.data.filter((x) => x.issue.id === issue.id).length).toBe(2);
    expect((await api("PATCH", "/v1/notification-preferences", alice, { slack_sla: true, email_sla: false })).json()).toMatchObject({ slack_sla: true, email_sla: false });
    expect((await api("PATCH", "/v1/notification-preferences", alice, { email_sla: true })).json()).toMatchObject({ slack_sla: true, email_sla: true });
    for (const body of [{}, { slack_sla: "no" }, { slack_sla: true, extra: 1 }]) {
      expect((await api("PATCH", "/v1/notification-preferences", alice, body)).statusCode).toBe(422);
    }
  });

  it("skips notifications read in the app and issues ignored since; rate limits retry, refusals do not", async () => {
    const read = await create("Read first", { assignee_membership_id: mem[alice] });
    const spam = await create("Spam", { assignee_membership_id: mem[alice] });
    await runSlaChecks(t.database.db, new Date(Date.now() + 6 * M));
    const from = lastOutbox;
    for (const r of await outbox(from, ["sla.warning"])) await notifySlaEvent(t.database.db, { workspaceId: r.workspace_id, type: r.type, payload: r.payload });
    const mine = (await api("GET", "/v1/notifications?unread=true", alice)).json() as { data: { id: string; issue: { id: string } }[] };
    expect((await api("POST", "/v1/notifications/read", alice, { ids: [mine.data.find((n) => n.issue.id === read.id)!.id] })).json()).toEqual({ updated: 1 });
    await inWs((tx) => changeStatus(tx, ws, { type: "user", id: alice }, spam.id, { category: "ignored" }));
    await deliver(from);
    expect(posts).toEqual([]);

    const retry = await create("Slack is busy", { assignee_membership_id: mem[alice] });
    await runSlaChecks(t.database.db, new Date(Date.now() + 6 * M));
    const f2 = lastOutbox;
    for (const r of await outbox(f2, ["sla.warning"])) await notifySlaEvent(t.database.db, { workspaceId: r.workspace_id, type: r.type, payload: r.payload });
    lastOutbox = await maxOutbox();
    const [ntf] = await withWorkspace(t.database.db, { workspaceId: ws, userId: alice }, (tx) => tx.select().from(schema.notifications).where(eq(schema.notifications.issueId, retry.id)));
    const dm = { workspaceId: ws, notificationId: ntf!.id, userId: alice };
    postMode = "ratelimited";
    await expect(sendNotificationDm(deps(), dm)).rejects.toThrow("ratelimited"); // claim rolled back → the job retries
    postMode = "ok";
    expect(await sendNotificationDm(deps(), dm)).toBe("sent");
    expect(await sendNotificationDm(deps(), dm)).toBe("already");
    expect(dmsTo("U0ALICE")).toHaveLength(1);
    // A permanent refusal (the app's Messages tab is off) is recorded once, not retried forever.
    const refused = await create("Messages tab off", { assignee_membership_id: mem[alice] });
    await runSlaChecks(t.database.db, new Date(Date.now() + 6 * M));
    for (const r of await outbox(lastOutbox, ["sla.warning"])) await notifySlaEvent(t.database.db, { workspaceId: r.workspace_id, type: r.type, payload: r.payload });
    lastOutbox = await maxOutbox();
    const [n2] = await withWorkspace(t.database.db, { workspaceId: ws, userId: alice }, (tx) => tx.select().from(schema.notifications).where(eq(schema.notifications.issueId, refused.id)));
    postMode = "messages_tab_disabled";
    expect(await sendNotificationDm(deps(), { workspaceId: ws, notificationId: n2!.id, userId: alice })).toBe("refused");
    postMode = "ok";
    expect(await sendNotificationDm(deps(), { workspaceId: ws, notificationId: n2!.id, userId: alice })).toBe("already");
    // A job naming someone else's notification reaches nothing (the worker works as the named recipient).
    expect(await sendNotificationDm(deps(), { workspaceId: ws, notificationId: n2!.id, userId: bob })).toBe("gone");
  });

  it("posts one notice per announcement in the issue's triage thread — never twice, never into a channel shared since", async () => {
    const issue = await create("Has a triage thread", { assignee_membership_id: mem[bob] });
    expect(await postTriageThread(deps(), { workspaceId: ws, issueId: issue.id })).toBe("posted");
    const [thread] = await inWs((tx) => tx.select().from(schema.issueSlackThreads).where(eq(schema.issueSlackThreads.issueId, issue.id)));
    posts.length = 0;
    const start = Date.now();
    await runSlaChecks(t.database.db, new Date(start + 6 * M));
    const [warning] = await outbox(lastOutbox, ["sla.warning"]);
    // Three concurrent jobs for the same announcement → one post.
    const ev = { workspaceId: ws, type: warning!.type, payload: warning!.payload };
    const results = await Promise.all([1, 2, 3].map(() => postSlaThreadNotice(deps(), ev)));
    expect(results.sort()).toEqual(["already", "already", "posted"]);
    expect(threadPosts()).toHaveLength(1);
    expect(threadPosts()[0]).toMatchObject({ channel: "C0TRIAGE", thread_ts: thread!.threadTs });
    expect(String(threadPosts()[0]!.text)).toMatch(/^:alarm_clock: \*SLA due soon · first response\* — due \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
    await deliver(); // the real consumers replay it: nothing more in the thread
    expect(threadPosts()).toHaveLength(1);

    // The triage channel is shared with another org before the breach: nothing is posted, the reason is kept.
    channelInfo.C0TRIAGE!.is_ext_shared = true;
    try {
      await runSlaChecks(t.database.db, new Date(start + 11 * M));
      await deliver();
    } finally { channelInfo.C0TRIAGE!.is_ext_shared = false; }
    expect(threadPosts()).toHaveLength(1);
    const notices = await inWs((tx) => tx.select().from(schema.issueSlackNotices).where(eq(schema.issueSlackNotices.issueId, issue.id)));
    expect(notices.map((n) => [n.dedupeKey.split(":")[0], n.state]).sort()).toEqual([["sla.breached", "skipped"], ["sla.warning", "posted"]]);
    expect(notices.find((n) => n.state === "skipped")!.detail).toMatch(/shared outside/);

    // An issue ignored since its thread was started gets no notice.
    await inWs((tx) => changeStatus(tx, ws, { type: "user", id: alice }, issue.id, { category: "ignored" }));
    expect(await postSlaThreadNotice(deps(), { workspaceId: ws, type: "sla.warning", payload: { issue_id: issue.id, target_id: "later" } })).toBe("ignored");
    expect(threadPosts()).toHaveLength(1);
    // An issue without a thread, and malformed events, post nothing.
    const plain = await create("No thread");
    expect(await postSlaThreadNotice(deps(), { workspaceId: ws, type: "sla.warning", payload: { issue_id: plain.id, target_id: "x" } })).toBe("no_thread");
    expect(await postSlaThreadNotice(deps(), { workspaceId: ws, type: "sla.warning", payload: { issue_id: "nope", target_id: "x" } })).toBe("ignored");
    expect(await postSlaThreadNotice(deps(), { workspaceId: ws, type: "issue.created", payload: { issue_id: plain.id, target_id: "x" } })).toBe("ignored");
    // Another workspace cannot reach this thread with a forged event.
    expect(await postSlaThreadNotice(deps(), { workspaceId: otherWs, type: "sla.warning", payload: { issue_id: issue.id, target_id: "forged" } })).toBe("no_thread");
  });

  it("an assignment (T-404c, ADR-051) is DM'd to the new assignee, with who did it, and posts nothing in the triage thread", async () => {
    const issue = await create("Refund <@U0BOB> please");
    lastOutbox = await maxOutbox();
    expect((await api("PATCH", `/v1/issues/${issue.key}`, bob, { assignee_membership_id: mem[alice] })).statusCode).toBe(200);
    for (const r of await outbox(lastOutbox, ["issue.assigned"])) await handlers[NOTIFY_QUEUE]!(job(r));
    await deliver();
    const [dm] = dmsTo("U0ALICE");
    expect(String(dm!.text)).toContain(`*Assigned to you* — <${ORIGIN}/inbox?issue=${issue.id}|${issue.key}> Refund &lt;@U0BOB&gt; please`);
    expect(String(dm!.text)).toContain("bob@example.com assigned this issue to you.");
    expect(threadPosts()).toEqual([]);
    expect(dmsTo("U0ALICE")).toHaveLength(1);
  });

  it("RLS: notices are tenant-isolated and written once; Slack erasure removes them with the thread", async () => {
    expect(await inWs((tx) => tx.select().from(schema.issueSlackNotices), otherWs)).toEqual([]);
    const mine = await inWs((tx) => tx.select().from(schema.issueSlackNotices));
    expect(mine.length).toBeGreaterThan(0);
    await expect(inWs((tx) => tx.update(schema.issueSlackNotices).set({ detail: "x" }))).rejects.toThrow();
    await expect(inWs((tx) => tx.delete(schema.issueSlackNotices))).rejects.toThrow();
    await expect(inWs((tx) => tx.insert(schema.issueSlackNotices).values({ workspaceId: ws, issueId: mine[0]!.issueId, dedupeKey: "cross", state: "skipped", detail: "x" }), otherWs)).rejects.toThrow();
    // The app may set slack_sent_at / slack_sla only (column grants).
    await expect(withWorkspace(t.database.db, { workspaceId: ws, userId: alice }, (tx) => tx.update(schema.notifications).set({ type: "sla.warning" }))).rejects.toThrow();
    // Erasure deletes the thread rows (ADR-044); their notices go with them.
    await inWs((tx) => tx.delete(schema.issueSlackThreads));
    expect(await inWs((tx) => tx.select().from(schema.issueSlackNotices))).toEqual([]);
  });
});
