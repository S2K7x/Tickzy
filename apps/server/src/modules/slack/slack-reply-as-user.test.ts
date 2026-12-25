import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHmac, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { schema, withWorkspace } from "@tickzy/db";
import { buildApp } from "../../app.ts";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { createSlackApi } from "../../lib/slack-api.ts";
import { createVault, localKeyWrapper, memberSlackContext, parseKeyring } from "../../lib/vault.ts";
import { createIngestRegistry } from "../ingest/channel.ts";
import { processInboundEvent } from "../ingest/processor.ts";
import { slackEventsChannel } from "./events-channel.ts";
import { slackDeliveryAdapter } from "./delivery-adapter.ts";
import { eraseSlackConnection } from "./erasure.ts";
import { createDeliveryRegistry } from "../messages/delivery.ts";
import { deliverPendingMessage } from "../messages/service.ts";

/** T-306b (ADR-056): reply as user, against a fake Slack Web API that knows one bot and several user tokens. */
const SIGNING = "slack-signing-secret-0123456789";
const KEYS = `k1:${randomBytes(32).toString("base64")}`;
const secret = (kind: string) => [kind, "1", "2", randomBytes(8).toString("hex")].join("-");
const BOT = secret("xoxb");
const TEAM = "T0ACME";
const TOKENS: Record<string, string> = { U0ALICE: secret("xoxp"), U0BEN: secret("xoxp") }; // Slack user → their token
const USERS: Record<string, Record<string, unknown>> = {
  U0HANK: { id: "U0HANK", team_id: "T0CUST", profile: { email: "hank@globex.com", display_name: "Hank" } },
  // Alice's Slack address differs from her Tickzy one: the link comes from her own authorisation, not from email.
  U0ALICE: { id: "U0ALICE", team_id: TEAM, profile: { email: "alice.w@acme-internal.io", display_name: "Alice W" } },
  U0BEN: { id: "U0BEN", team_id: TEAM, profile: { email: "ben@acme-internal.io", display_name: "Ben" } },
  U0GUEST: { id: "U0GUEST", team_id: "T0CUST", profile: { display_name: "Guest" } },
  U0GONE: { id: "U0GONE", team_id: TEAM, deleted: true, profile: { display_name: "Gone" } },
};
let grant: Record<string, unknown> = {};
const asUser = (user: string, over: Record<string, unknown> = {}, scope = "chat:write") =>
  ({ ok: true, app_id: "A0APP", authed_user: { id: user, scope, access_token: TOKENS[user] ?? secret("xoxp"), token_type: "user" }, team: { id: TEAM }, enterprise: null, is_enterprise_install: false, ...over });
let userPost: string = "ok"; // error for posts with a user token
let botPost: string = "ok";
let onPost: ((body: Record<string, unknown>, ts: string) => Promise<void>) | null = null;
const posts: { token: string; body: Record<string, unknown>; ts: string }[] = [];
const revoked: string[] = [];
let revokeStatus = 200;
let posted = 0;

const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => void (async () => {
    const url = new URL(req.url!, "http://x");
    const method = url.pathname.replace("/api/", "");
    const send = (j: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json", ...(status === 429 ? { "retry-after": "1" } : {}) }); res.end(JSON.stringify(j)); };
    const token = (req.headers.authorization ?? "").replace("Bearer ", "");
    const isBot = token === BOT;
    if (method === "oauth.v2.access") return send(new URLSearchParams(raw).get("code") === "install"
      ? { ok: true, access_token: BOT, token_type: "bot", scope: "chat:write", bot_user_id: "U0TICKZY", app_id: "A0APP", team: { id: TEAM, name: "Acme" } } : grant);
    if (method === "apps.uninstall") return send({ ok: true });
    if (method === "auth.revoke") { revoked.push(token); return send({ ok: true, revoked: true }, revokeStatus); }
    if (method === "chat.postMessage") {
      const mode = isBot ? botPost : userPost;
      if (mode === "ratelimited") return send({}, 429);
      if (mode !== "ok") return send({ ok: false, error: mode });
      if (!isBot && !Object.values(TOKENS).includes(token)) return send({ ok: false, error: "invalid_auth" });
      const body = JSON.parse(raw) as Record<string, unknown>;
      const ts = `1800000000.${String(++posted).padStart(6, "0")}`;
      posts.push({ token, body, ts });
      await onPost?.(body, ts);
      return send({ ok: true, channel: body.channel, ts });
    }
    if (!isBot) return send({ ok: false, error: "invalid_auth" }); // everything else is the bot's
    if (method === "conversations.list") return send({ ok: true, channels: [{ id: "C0CUST", name: "globex", is_member: true, is_ext_shared: true }], response_metadata: { next_cursor: "" } });
    if (method === "users.info") {
      const u = USERS[url.searchParams.get("user") ?? ""];
      return send(u ? { ok: true, user: u } : { ok: false, error: "user_not_found" });
    }
    send({ ok: false, error: "unknown_method" });
  })());
});

let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance;
let alice: string; let ben: string; let vera: string; let ws: string; let other: string;
const vault = createVault(localKeyWrapper(parseKeyring(KEYS)));
let ingest: ReturnType<typeof createIngestRegistry>;
let channels: ReturnType<typeof createDeliveryRegistry>;
let n = 0;

const start = (user: string, path = "me/connect", workspace = ws) => app.inject({ method: "POST", url: `/v1/channels/slack/${path}`, headers: auth(user, workspace) });
async function finish(res: Awaited<ReturnType<typeof start>>, user: string, code = "member") {
  expect(res.statusCode).toBe(200);
  const cookie = res.cookies.find((c) => c.name === "__Host-tz_slack")!.value;
  const back = await app.inject({ url: `/v1/channels/slack/oauth/callback?code=${code}&state=${new URL(res.json().url).searchParams.get("state")}`, headers: { ...auth(user), cookie: `__Host-tz_slack=${cookie}` } });
  expect(back.statusCode).toBe(302);
  const to = new URL(String(back.headers.location));
  return `${to.pathname}${to.search}`;
}
async function connect(user: string, slackUser: string) {
  grant = asUser(slackUser);
  expect(await finish(await start(user), user)).toBe("/settings/slack?member=connected");
}
const me = async (user: string) => (await app.inject({ url: "/v1/channels/slack/me", headers: auth(user, ws) })).json();
const accounts = async () => (await t.owner.query("SELECT * FROM member_slack_accounts ORDER BY connected_at")).rows;
const audits = async (action: string) => (await t.owner.query("SELECT * FROM audit_log WHERE action = $1 ORDER BY created_at", [action])).rows;

async function receive(event: Record<string, unknown>, eventTime = Math.floor(Date.now() / 1000)) {
  const raw = JSON.stringify({ type: "event_callback", team_id: TEAM, api_app_id: "A0APP", event_id: `Ev${++n}`, event_time: eventTime, authorizations: [{ team_id: TEAM }], event });
  const ts = Math.floor(Date.now() / 1000);
  const res = await app.inject({ method: "POST", url: "/ingest/slack", payload: raw, headers: { "content-type": "application/json", "x-slack-request-timestamp": String(ts),
    "x-slack-signature": `v0=${createHmac("sha256", SIGNING).update(`v0:${ts}:${raw}`).digest("hex")}` } });
  expect(res.statusCode).toBe(200);
}
/** Processes waiting events; returns the errors of those that will be retried. */
async function drain() {
  const errors: string[] = [];
  for (const ev of (await t.owner.query("SELECT id, workspace_id FROM inbound_events WHERE status = 'received' ORDER BY received_at")).rows) {
    await processInboundEvent(t.database.db, ingest, { workspaceId: ev.workspace_id, inboundEventId: ev.id, finalAttempt: false }, () => undefined).catch((e: Error) => errors.push(e.message));
  }
  return errors;
}
/** A customer's new thread; returns its issue and root ts. */
async function newIssue() {
  const ts = `${1700000000 + ++n}.000100`;
  await receive({ type: "message", channel: "C0CUST", user: "U0HANK", text: `Help ${n}`, ts });
  await drain();
  const m = (await t.owner.query("SELECT issue_id FROM messages WHERE external_id = $1", [`C0CUST:${ts}`])).rows[0];
  return { issue: m.issue_id as string, root: ts };
}
async function reply(user: string, issue: string, body = "On it") {
  const res = await app.inject({ method: "POST", url: `/v1/issues/${issue}/messages`, headers: auth(user, ws), payload: { body, visibility: "public" } });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}
const send = (messageId: string, retryCount = 0) => deliverPendingMessage(t.database.db, channels, { workspaceId: ws, messageId, retryCount });
const row = async (id: string) => (await t.owner.query("SELECT * FROM messages WHERE id = $1", [id])).rows[0];
const outgoing = async (issue: string) => (await t.owner.query("SELECT * FROM messages WHERE issue_id = $1 AND direction = 'out' ORDER BY created_at", [issue])).rows;
const setMember = (user: string, sql: string) => t.owner.query(`UPDATE memberships SET ${sql} WHERE workspace_id = $1 AND user_id = $2`, [ws, user]);

async function installSlack() {
  expect(await finish(await start(alice, "install"), alice, "install")).toBe("/settings/slack?connected=1");
  const cfg = await app.inject({ method: "PATCH", url: "/v1/channels/slack/channels", headers: auth(alice, ws), payload: { channels: [{ slack_channel_id: "C0CUST", enabled: true, endpoint_type: "customer" }] } });
  expect(cfg.statusCode).toBe(200);
}

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  const api = createSlackApi({ clientId: "1111.2222", clientSecret: "slack-client-secret-0123", baseUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}` });
  ingest = createIngestRegistry([slackEventsChannel({ signingSecret: SIGNING, api, vault })]);
  t = await setupTestApp();
  channels = createDeliveryRegistry([slackDeliveryAdapter({ db: t.database.db, api, vault })]);
  app = await buildApp({ config: { ...testConfig, SLACK_CLIENT_ID: "1111.2222", SLACK_CLIENT_SECRET: "slack-client-secret-0123", TOKEN_ENCRYPTION_KEYS: KEYS }, database: t.database, email: t.email, slackApi: api, ingest, channels });
  alice = await t.createUser("alice@example.com");
  ben = await t.createUser("ben@example.com");
  vera = await t.createUser("vera@example.com");
  const mk = async (slug: string, prefix: string) => (await app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: slug, slug, issue_prefix: prefix } })).json().id as string;
  ws = await mk("acme", "ACME");
  other = await mk("other", "OTH");
  for (const [user, role] of [[ben, "agent"], [vera, "viewer"]] as const) {
    await t.owner.query("INSERT INTO memberships (id, workspace_id, user_id, role) SELECT 'mem_' || gen_ulid(), $1, $2, $3", [ws, user, role]);
  }
});
afterAll(async () => { await app.close(); await t.teardown(); fake.closeAllConnections(); fake.close(); });
beforeEach(() => { userPost = botPost = "ok"; onPost = null; posts.length = 0; revoked.length = 0; revokeStatus = 200; });

describe("authorising your own Slack account", () => {
  it("needs a connected Slack workspace, a signed-in member and the right to reply", async () => {
    expect(await me(ben)).toEqual({ available: false, team_name: null, account: null });
    expect((await start(ben)).statusCode).toBe(409);
    await installSlack();
    expect(await me(ben)).toEqual({ available: true, team_name: "Acme", account: null });
    expect((await start(vera)).statusCode).toBe(403);
    expect((await app.inject({ url: "/v1/channels/slack/me", headers: auth(vera, ws) })).statusCode).toBe(403);
    expect((await start(ben, "me/connect", other)).statusCode).toBe(404);
    const tok = (await app.inject({ method: "POST", url: "/v1/api-tokens", headers: auth(alice, ws), payload: { name: "bot", scopes: ["issues:reply"], expires_in_days: null } })).json();
    const viaToken = await app.inject({ method: "POST", url: "/v1/channels/slack/me/connect", headers: { authorization: `Bearer ${tok.token}` } });
    expect(viaToken.statusCode).toBe(403);
  });

  it("asks Slack only for posting as the user, in the connected workspace; stores the token sealed, audited, never returned", async () => {
    const res = await start(ben);
    const url = new URL(res.json().url);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ scope: "", user_scope: "chat:write", team: TEAM });
    grant = asUser("U0BEN");
    expect(await finish(res, ben)).toBe("/settings/slack?member=connected");
    const status = await me(ben);
    expect(status).toEqual({ available: true, team_name: "Acme", account: { name: "Ben", connected_at: expect.any(String) } });
    const [a] = await accounts();
    expect(a).toMatchObject({ workspace_id: ws, user_id: ben, slack_user_id: "U0BEN" });
    expect(a.credentials_enc.toString("utf8")).not.toContain(TOKENS.U0BEN);
    expect(JSON.parse(vault.open(a.credentials_enc, memberSlackContext(ws, a.id)))).toEqual({ user_token: TOKENS.U0BEN });
    expect(() => vault.open(a.credentials_enc, memberSlackContext(other, a.id))).toThrow();
    const [log] = await audits("slack.member_connected");
    expect(log).toMatchObject({ actor_id: ben, metadata: { user_id: ben, slack_user_id: "U0BEN", scopes: ["chat:write"] } });
    expect(JSON.stringify([status, log])).not.toContain(TOKENS.U0BEN);
    // The admin's install is untouched, and Ben — an agent — did not gain it.
    expect((await app.inject({ url: "/v1/channels/slack", headers: auth(ben, ws) })).statusCode).toBe(403);
  });

  it("the callback is bound to the member who started it; cancelling changes nothing", async () => {
    grant = asUser("U0ALICE");
    expect(await finish(await start(ben), alice)).toBe("/settings/slack?member=invalid_state");
    const res = await start(alice);
    const cookie = res.cookies.find((c) => c.name === "__Host-tz_slack")!.value;
    const cancelled = await app.inject({ url: "/v1/channels/slack/oauth/callback?error=access_denied", headers: { ...auth(alice), cookie: `__Host-tz_slack=${cookie}` } });
    expect(String(cancelled.headers.location)).toMatch(/\/settings\/slack\?member=cancelled$/);
    expect(await accounts()).toHaveLength(1);
  });

  it.each([
    ["another Slack workspace", () => asUser("U0ALICE", { team: { id: "T0ELSE" } }), "wrong_workspace"],
    ["another app", () => asUser("U0ALICE", { app_id: "A0OTHER" }), "wrong_workspace"],
    ["an outside guest", () => asUser("U0GUEST"), "wrong_workspace"],
    ["a deactivated person", () => asUser("U0GONE"), "wrong_workspace"],
    ["a Slack account another member uses", () => asUser("U0BEN"), "taken"],
    ["a grant without chat:write", () => asUser("U0ALICE", {}, "identity.basic"), "slack_error"],
    ["a bot token only", () => ({ ok: true, app_id: "A0APP", access_token: BOT, token_type: "bot", team: { id: TEAM }, authed_user: { id: "U0ALICE" } }), "slack_error"],
    ["an organisation-wide grant", () => asUser("U0ALICE", { team: null, is_enterprise_install: true }), "enterprise"],
  ])("refuses %s, and revokes nothing at Slack", async (_what, g, reason) => {
    grant = g();
    expect(await finish(await start(alice), alice)).toBe(`/settings/slack?member=${reason}`);
    expect((await accounts()).map((a) => a.user_id)).toEqual([ben]);
    expect(revoked).toEqual([]);
  });

  it("a member who lost the right to reply while Slack asked them gets nothing", async () => {
    const res = await start(alice);
    grant = asUser("U0ALICE");
    await setMember(alice, "role = 'viewer'");
    expect(await finish(res, alice)).toBe("/settings/slack?member=forbidden");
    await setMember(alice, "role = 'admin'");
    expect(await accounts()).toHaveLength(1);
  });

  it("is personal: another member, no member and another workspace cannot read, take or delete the token", async () => {
    const all = (ctx: { workspaceId: string; userId?: string }) => withWorkspace(t.database.db, ctx, async (tx) => ({
      seen: (await tx.select().from(schema.memberSlackAccounts)).length, deleted: (await tx.delete(schema.memberSlackAccounts).returning()).length }));
    expect(await all({ workspaceId: ws, userId: alice })).toEqual({ seen: 0, deleted: 0 });
    expect(await all({ workspaceId: ws })).toEqual({ seen: 0, deleted: 0 });
    expect(await all({ workspaceId: other, userId: ben })).toEqual({ seen: 0, deleted: 0 });
    const [a] = await accounts();
    await expect(withWorkspace(t.database.db, { workspaceId: ws, userId: alice }, (tx) => tx.insert(schema.memberSlackAccounts).values({
      id: a.id.replace(/.$/, "Z"), workspaceId: ws, userId: vera, connectionId: a.connection_id, slackUserId: "U0X", slackName: "x", credentialsEnc: a.credentials_enc })))
      .rejects.toMatchObject({ cause: { message: expect.stringContaining("row-level security") } });
    // The workspace-scoped function cannot reach another workspace's rows either.
    const res = await withWorkspace(t.database.db, { workspaceId: other }, (tx) => tx.execute(`SELECT * FROM forget_member_slack_accounts('${a.connection_id}', NULL, NULL)`));
    expect(res.rows).toEqual([]);
    expect(await accounts()).toHaveLength(1);
    expect(await me(alice)).toMatchObject({ account: null });
  });
});

describe("delivery", () => {
  it("posts with the author's own token, without a bot name, into the thread; others keep replying as the bot", async () => {
    const { issue, root } = await newIssue();
    const mine = await reply(ben, issue, "Fixed <!channel> & done");
    expect(await send(mine)).toBe("sent");
    expect(posts).toEqual([{ token: TOKENS.U0BEN, ts: expect.any(String), body: { channel: "C0CUST", text: "Fixed &lt;!channel&gt; &amp; done", thread_ts: root, unfurl_links: false, unfurl_media: false } }]);
    expect(await row(mine)).toMatchObject({ delivery_state: "sent", external_id: `C0CUST:${posts[0]!.ts}`, author_id: ben, meta: { slack_sender: { as: "user", user_id: "U0BEN" } } });
    const hers = await reply(alice, issue);
    await send(hers);
    expect(posts[1]).toMatchObject({ token: BOT, body: { username: "alice@example.com (acme)" } });
    expect((await row(hers)).meta).toEqual({ slack_sender: { as: "bot" } });
  });

  it("an internal note is never posted as the user either", async () => {
    const { issue } = await newIssue();
    const res = await app.inject({ method: "POST", url: `/v1/issues/${issue}/messages`, headers: auth(ben, ws), payload: { body: "secret", visibility: "internal" } });
    expect(await send(res.json().id)).toBe("skipped");
    expect(posts).toEqual([]);
  });

  it.each([["not_in_channel", "not_in_channel"], ["channel_not_found", "not_in_channel"], ["restricted_action", "not_allowed"]])(
    "Slack refuses the person (%s): the same reply goes out once as the bot, and says why", async (error, fallback) => {
      const { issue, root } = await newIssue();
      const id = await reply(ben, issue);
      userPost = error;
      expect(await send(id)).toBe("sent");
      expect(posts.map((p) => [p.token, p.body.thread_ts, p.body.username])).toEqual([[BOT, root, "ben@example.com (acme)"]]);
      expect((await row(id)).meta).toEqual({ slack_sender: { as: "bot", fallback } });
      expect(await accounts()).toHaveLength(1); // still authorised for channels they are in
    });

  it("a rate limit is retried as the user; an unclear Slack error too (never posted twice as the bot)", async () => {
    const { issue } = await newIssue();
    const id = await reply(ben, issue);
    for (const e of ["ratelimited", "internal_error"]) {
      userPost = e;
      await expect(send(id)).rejects.toThrow();
      expect(posts).toEqual([]);
      expect((await row(id)).delivery_state).toBe("pending");
    }
    userPost = "ok";
    expect(await send(id, 1)).toBe("sent");
    expect(posts.map((p) => p.token)).toEqual([TOKENS.U0BEN]);
  });

  it("an archived channel fails for the user as it does for the bot", async () => {
    const { issue } = await newIssue();
    const id = await reply(ben, issue);
    userPost = "is_archived";
    expect(await send(id)).toBe("failed");
    expect((await row(id)).meta.delivery_error).toBe("The Slack channel is archived.");
    expect(posts).toEqual([]);
  });

  it("access removed at Slack: the token is forgotten, audited, and the reply still reaches the customer as the bot", async () => {
    const { issue } = await newIssue();
    const id = await reply(ben, issue);
    userPost = "token_revoked";
    expect(await send(id)).toBe("sent");
    expect(posts.map((p) => p.token)).toEqual([BOT]);
    expect((await row(id)).meta).toEqual({ slack_sender: { as: "bot", fallback: "access_ended" } });
    expect(await accounts()).toEqual([]);
    expect((await audits("slack.member_disconnected")).at(-1)).toMatchObject({ actor_type: "system", metadata: { user_id: ben, slack_user_id: "U0BEN", reason: "token_revoked" } });
    await connect(ben, "U0BEN");
  });
});

describe("Slack's echo, edits and deletes of a reply posted as the user", () => {
  const echo = (p: { body: Record<string, unknown>; ts: string }, over = {}) => ({ type: "message", channel: "C0CUST", user: "U0BEN", text: p.body.text, ts: p.ts, thread_ts: p.body.thread_ts, ...over });

  it("the echo is not recorded a second time, with or without app ids on it", async () => {
    const { issue } = await newIssue();
    await send(await reply(ben, issue));
    await receive(echo(posts[0]!));
    await receive(echo(posts[0]!, { bot_id: "B0APP", app_id: "A0APP" }));
    expect(await drain()).toEqual([]);
    expect(await outgoing(issue)).toHaveLength(1);
  });

  it("an echo that arrives before the reply's id is stored waits, then is recognised", async () => {
    const { issue } = await newIssue();
    const id = await reply(ben, issue);
    let early: string[] = [];
    onPost = async (body, ts) => { await receive(echo({ body, ts })); early = await drain(); };
    expect(await send(id)).toBe("sent");
    expect(early).toEqual([expect.stringContaining("retry once its Slack id is known")]);
    expect(await outgoing(issue)).toHaveLength(1);
    expect(await drain()).toEqual([]);
    expect(await outgoing(issue)).toHaveLength(1);
  });

  it("something the same person types in Slack is still recorded, also while another reply is only queued", async () => {
    const { issue, root } = await newIssue();
    await reply(alice, issue); // pending as the bot: not Ben's
    await receive({ type: "message", channel: "C0CUST", user: "U0BEN", text: "Typed in Slack", ts: "1790000000.000100", thread_ts: root });
    expect(await drain()).toEqual([]);
    expect((await outgoing(issue)).map((m) => m.body_text).sort()).toEqual(["On it", "Typed in Slack"]);
  });

  it("a colleague typing in the same thread while the reply is being posted is recorded at once", async () => {
    const { issue, root } = await newIssue();
    const id = await reply(ben, issue);
    let errors: string[] = ["not run"];
    onPost = async () => {
      await receive({ type: "message", channel: "C0CUST", user: "U0ALICE", text: "Me too", ts: "1790000001.000100", thread_ts: root });
      errors = await drain();
    };
    await send(id);
    expect(errors).toEqual([]);
    expect((await outgoing(issue)).map((m) => m.body_text).sort()).toEqual(["Me too", "On it"]);
  });

  it("an edit by that person updates the reply; previews and other people's app messages do not", async () => {
    const { issue } = await newIssue();
    const id = await reply(ben, issue, "It is fixd");
    await send(id);
    const change = (text: string, over: Record<string, unknown> = {}) => receive({ type: "message", subtype: "message_changed", channel: "C0CUST", ts: "1.1", message: { user: "U0BEN", text, ts: posts[0]!.ts, bot_id: "B0APP", app_id: "A0APP", ...over } });
    await change("It is fixd (preview)");
    await change("Forged", { user: "U0ALICE", edited: { user: "U0ALICE", ts: "2.0" } });
    await drain();
    expect(await row(id)).toMatchObject({ body_text: "It is fixd", edited_at: null });
    await change("It is fixed", { edited: { user: "U0BEN", ts: "2.0" } });
    await drain();
    expect((await row(id)).body_text).toBe("It is fixed");
    expect((await row(id)).edited_at).not.toBeNull();
    // A bot reply edited by an app event stays as written.
    const bot = await reply(alice, issue, "From the bot");
    await send(bot);
    await receive({ type: "message", subtype: "message_changed", channel: "C0CUST", ts: "1.2", message: { user: "U0TICKZY", text: "x", ts: posts[1]!.ts, bot_id: "B0APP", edited: { user: "U0TICKZY", ts: "2.0" } } });
    await drain();
    expect((await row(bot)).body_text).toBe("From the bot");
  });

  it("deleting it in Slack erases the text here", async () => {
    const { issue } = await newIssue();
    const id = await reply(ben, issue, "Oops wrong customer");
    await send(id);
    await receive({ type: "message", subtype: "message_deleted", channel: "C0CUST", ts: "1.1", deleted_ts: posts[0]!.ts });
    await drain();
    expect(await row(id)).toMatchObject({ body_text: "", deleted_at: expect.any(Date) });
  });
});

describe("ending it", () => {
  it("disconnecting deletes the token here and revokes it at Slack; replies go out as the bot again", async () => {
    const del = () => app.inject({ method: "DELETE", url: "/v1/channels/slack/me", headers: auth(ben, ws) });
    expect((await del()).statusCode).toBe(204);
    expect(revoked).toEqual([TOKENS.U0BEN]);
    expect(await accounts()).toEqual([]);
    expect((await audits("slack.member_disconnected")).at(-1)).toMatchObject({ actor_id: ben, metadata: { slack_user_id: "U0BEN" } });
    expect((await del()).statusCode).toBe(404);
    const { issue } = await newIssue();
    await send(await reply(ben, issue));
    expect(posts.map((p) => p.token)).toEqual([BOT]);
    await connect(ben, "U0BEN");
    revokeStatus = 429; // Slack busy: the token is gone here all the same
    expect((await del()).statusCode).toBe(204);
    expect(await accounts()).toEqual([]);
  });

  it("tokens_revoked for a person forgets only theirs, and a stale event does not undo a newer authorisation", async () => {
    await connect(ben, "U0BEN");
    await connect(alice, "U0ALICE");
    const now = Math.floor(Date.now() / 1000);
    await receive({ type: "tokens_revoked", tokens: { oauth: ["U0BEN"], bot: [] } }, now - 60);
    await drain();
    expect(await accounts()).toHaveLength(2);
    await receive({ type: "tokens_revoked", tokens: { oauth: ["U0BEN"] } }, now + 5);
    await drain();
    expect((await accounts()).map((a) => a.slack_user_id)).toEqual(["U0ALICE"]);
    expect((await audits("slack.member_disconnected")).at(-1)).toMatchObject({ actor_type: "system", metadata: { user_id: ben, reason: "tokens_revoked" } });
    expect((await app.inject({ url: "/v1/channels/slack", headers: auth(alice, ws) })).json().connection).not.toBeNull();
  });

  it.each([["deactivated", "status = 'deactivated'", "status = 'active'"], ["made a viewer", "role = 'viewer'", "role = 'agent'"], ["made a collaborator", "role = 'collaborator'", "role = 'agent'"]])(
    "a member who is %s loses the token at once", async (_w, change, undo) => {
      await connect(ben, "U0BEN");
      await setMember(ben, "role = 'admin'");
      await setMember(ben, "role = 'agent'");
      expect(await accounts()).toHaveLength(2); // still able to reply: kept
      await setMember(ben, change);
      expect((await accounts()).map((a) => a.user_id)).toEqual([alice]);
      await setMember(ben, undo);
      expect(await me(ben)).toMatchObject({ account: null });
    });

  it("a removed member's token goes with the membership", async () => {
    await connect(ben, "U0BEN");
    const id = (await t.owner.query("SELECT id FROM memberships WHERE workspace_id = $1 AND user_id = $2", [ws, ben])).rows[0].id;
    expect((await app.inject({ method: "DELETE", url: `/v1/members/${id}`, headers: auth(alice, ws) })).statusCode).toBe(204);
    expect((await accounts()).map((a) => a.user_id)).toEqual([alice]);
  });

  it("disconnecting the workspace from Slack forgets every member's token; erasure removes the Slack ids replies were posted as", async () => {
    const { issue } = await newIssue();
    const id = await reply(alice, issue, "As Alice");
    await send(id);
    expect((await row(id)).meta.slack_sender).toEqual({ as: "user", user_id: "U0ALICE" });
    const pending = await start(alice);
    expect((await app.inject({ method: "DELETE", url: "/v1/channels/slack", headers: auth(alice, ws) })).statusCode).toBe(204);
    expect(await accounts()).toEqual([]);
    expect(await me(alice)).toEqual({ available: false, team_name: null, account: null });
    // An authorisation still under way finds no connection to join.
    grant = asUser("U0ALICE");
    expect(await finish(pending, alice)).toBe("/settings/slack?member=not_connected");
    const conn = (await t.owner.query("SELECT id FROM channel_connections WHERE workspace_id = $1 AND kind = 'slack'", [ws])).rows[0].id;
    await withWorkspace(t.database.db, { workspaceId: ws }, (tx) => eraseSlackConnection(tx, ws, conn, { type: "system", id: null }));
    expect(await row(id)).toMatchObject({ body_text: "As Alice", meta: { slack_sender: { as: "user" } } });
    expect((await row(id)).meta.slack_sender).not.toHaveProperty("user_id");
  });
});
