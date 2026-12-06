import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { newId } from "@tickzy/shared";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../app.ts";
import { loadConfig } from "../../config.ts";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { createSlackApi } from "../../lib/slack-api.ts";
import { connectionContext, createVault, localKeyWrapper, parseKeyring } from "../../lib/vault.ts";

/** T-304a (ADR-038): Slack OAuth install + envelope-encrypted token, against a fake Slack Web API. */
const CLIENT_ID = "1111.2222";
const CLIENT_SECRET = "slack-client-secret-0123";
const KEYS = `k1:${randomBytes(32).toString("base64")}`;
const BOT_TOKEN = `xoxb-${"7".repeat(12)}-${"8".repeat(12)}-SecretPart${randomBytes(6).toString("hex")}`;

// Fake Slack: oauth.v2.access answers per the code; records every call.
const calls: { method: string; auth: string | undefined; form: Record<string, string> }[] = [];
let slackMode: "normal" | "ratelimited" | "revoked" = "normal";
const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const method = req.url!.split("?")[0]!.replace("/api/", "");
    const form = Object.fromEntries(new URLSearchParams(raw));
    calls.push({ method, auth: req.headers.authorization, form });
    const send = (j: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    if (method === "oauth.v2.access") {
      if (req.headers.authorization !== `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`) return send({ ok: false, error: "invalid_client_id" });
      if (form.code === "enterprise") return send({ ok: true, access_token: "xoxb-e", token_type: "bot", bot_user_id: "U0BOT", app_id: "A1", team: null, is_enterprise_install: true, enterprise: { id: "E1" } });
      if (form.code === "used") return send({ ok: false, error: "invalid_code" });
      const team = form.code === "team2" ? { id: "T0OTHER", name: "Other Corp" } : { id: "T0ACME", name: "Acme Corp" };
      return send({ ok: true, access_token: BOT_TOKEN, token_type: "bot", scope: "channels:read,chat:write", bot_user_id: "U0BOT", app_id: "A0APP", team, enterprise: null, authed_user: { id: "U0ADMIN" } });
    }
    if (method === "apps.uninstall") return send({ ok: true });
    if (method === "conversations.list") {
      calls.at(-1)!.form = Object.fromEntries(new URL(req.url!, "http://x").searchParams);
      if (slackMode === "ratelimited") { res.writeHead(429, { "retry-after": "17" }); return res.end(); }
      if (slackMode === "revoked") return send({ ok: false, error: "token_revoked" });
      if (req.headers.authorization !== `Bearer ${BOT_TOKEN}`) return send({ ok: false, error: "invalid_auth" });
      const page1 = [{ id: "C0SHARED", name: "acme-support", is_private: false, is_member: true, is_ext_shared: true },
        { id: "C0ARCHIVED", name: "old", is_archived: true, is_member: true }];
      const page2 = [{ id: "G0PRIVATE", name: "support-team", is_private: true, is_member: true, is_ext_shared: false },
        { id: "C0GENERAL", name: "general", is_private: false, is_member: false, is_ext_shared: false }];
      const second = new URL(req.url!, "http://x").searchParams.get("cursor") === "page2";
      return send({ ok: true, channels: second ? page2 : page1, response_metadata: { next_cursor: second ? "" : "page2" } });
    }
    send({ ok: false, error: "unknown_method" });
  });
});

let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance;
let alice: string; let bob: string; let ws: string; let ws2: string;
let clock = Date.now();
const vault = createVault(localKeyWrapper(parseKeyring(KEYS)));
const config = { ...testConfig, SLACK_CLIENT_ID: CLIENT_ID, SLACK_CLIENT_SECRET: CLIENT_SECRET, TOKEN_ENCRYPTION_KEYS: KEYS };

async function start(user = alice, workspace = ws) {
  const res = await app.inject({ method: "POST", url: "/v1/channels/slack/install", headers: auth(user, workspace) });
  expect(res.statusCode).toBe(200);
  const cookie = res.cookies.find((c) => c.name === "__Host-tz_slack")!;
  return { url: new URL(res.json().url), cookie, setCookie: String(res.headers["set-cookie"]) };
}
const callback = (query: string, cookie: string | null, user = alice) =>
  app.inject({ url: `/v1/channels/slack/oauth/callback?${query}`, headers: { ...auth(user), ...(cookie ? { cookie: `__Host-tz_slack=${cookie}` } : {}) } });
const outcome = (res: { statusCode: number; headers: Record<string, unknown> }) => {
  expect(res.statusCode).toBe(302);
  return new URL(String(res.headers.location)).search;
};
const connections = async (workspace: string) => (await t.owner.query("SELECT * FROM channel_connections WHERE workspace_id = $1 AND kind = 'slack' ORDER BY created_at", [workspace])).rows;

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  t = await setupTestApp();
  const slackApi = createSlackApi({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, baseUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}` });
  app = await buildApp({ config, database: t.database, email: t.email, slackApi, now: () => clock });
  alice = await t.createUser("alice@example.com");
  bob = await t.createUser("bob@example.com");
  const mk = async (slug: string, prefix: string) => (await app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: slug, slug, issue_prefix: prefix } })).json().id as string;
  ws = await mk("acme", "ACME");
  ws2 = await mk("second", "SEC");
  await t.owner.query("INSERT INTO memberships (id, workspace_id, user_id, role) VALUES ($1, $2, $3, 'agent')", [newId("membership"), ws, bob]);
});
afterAll(async () => { await app.close(); await t.teardown(); fake.closeAllConnections(); fake.close(); });

describe("Slack install (T-304a)", () => {
  it("only admins start an install; the Slack URL carries our client, minimal bot scopes, redirect and a random state", async () => {
    expect((await app.inject({ method: "POST", url: "/v1/channels/slack/install", headers: auth(bob, ws) })).statusCode).toBe(403);
    expect((await app.inject({ url: "/v1/channels/slack", headers: auth(alice, ws) })).json()).toEqual({ configured: true, connection: null, pending_erasure: [] });
    const { url, cookie, setCookie } = await start();
    expect(url.origin + url.pathname).toBe("https://slack.com/oauth/v2/authorize");
    expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(url.searchParams.get("redirect_uri")).toBe(`${testConfig.APP_ORIGIN}/v1/channels/slack/oauth/callback`);
    expect(url.searchParams.get("scope")!.split(",")).toContain("chat:write");
    expect(url.searchParams.get("state")!.length).toBeGreaterThanOrEqual(43);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(setCookie).toMatch(/Secure/); // __Host- prefix: Secure, Path=/, no Domain
    expect(JSON.parse(Buffer.from(cookie.value, "base64url").toString())).toMatchObject({ workspaceId: ws, userId: alice });
  });

  it("refuses a forged, missing, foreign, expired or cancelled callback — nothing is exchanged", async () => {
    const before = calls.length;
    const { url, cookie } = await start();
    const state = url.searchParams.get("state")!;
    expect(outcome(await callback(`code=c&state=${state}x`, cookie.value))).toBe("?error=invalid_state");
    expect(outcome(await callback(`code=c&state=${state}`, null))).toBe("?error=invalid_state"); // no cookie (another browser)
    expect(outcome(await callback(`code=c&state=${state}`, cookie.value, bob))).toBe("?error=invalid_state"); // another signed-in user
    clock += 11 * 60_000;
    expect(outcome(await callback(`code=c&state=${state}`, cookie.value))).toBe("?error=expired");
    clock -= 11 * 60_000;
    expect(outcome(await callback("error=access_denied", cookie.value))).toBe("?error=cancelled");
    expect(calls.length).toBe(before);
  });

  it("onboarding can ask to come back to /setup; only fixed pages are accepted, never a URL (T-309)", async () => {
    const res = await app.inject({ method: "POST", url: "/v1/channels/slack/install", headers: auth(alice, ws), payload: { return_to: "setup" } });
    const cookie = res.cookies.find((c) => c.name === "__Host-tz_slack")!.value;
    const back = await callback("error=access_denied", cookie);
    expect(back.statusCode).toBe(302);
    expect(String(back.headers.location)).toBe(`${testConfig.APP_ORIGIN}/setup?step=slack&error=cancelled`);
    expect((await app.inject({ method: "POST", url: "/v1/channels/slack/install", headers: auth(alice, ws), payload: { return_to: "https://evil.example" } })).statusCode).toBe(422);
    // A cookie edited to point elsewhere is not trusted at all.
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(cookie, "base64url").toString()), returnTo: "//evil.example" })).toString("base64url");
    expect(String((await callback("error=access_denied", forged)).headers.location)).toBe(`${testConfig.APP_ORIGIN}/settings/slack?error=cancelled`);
  });

  it("an admin demoted between start and callback cannot complete it", async () => {
    const { url, cookie } = await start();
    await t.owner.query("UPDATE memberships SET role = 'agent' WHERE workspace_id = $1 AND user_id = $2", [ws, alice]);
    try {
      expect(outcome(await callback(`code=good&state=${url.searchParams.get("state")}`, cookie.value))).toBe("?error=forbidden");
    } finally {
      await t.owner.query("UPDATE memberships SET role = 'admin' WHERE workspace_id = $1 AND user_id = $2", [ws, alice]);
    }
    expect(await connections(ws)).toHaveLength(0);
  });

  it("a valid callback exchanges the code (Basic auth) and stores the token encrypted, bound to its row", async () => {
    const { url, cookie } = await start();
    const res = await callback(`code=good&state=${url.searchParams.get("state")}`, cookie.value);
    expect(outcome(res)).toBe("?connected=1");
    expect(String(res.headers.location)).toBe(`${testConfig.APP_ORIGIN}/settings/slack?connected=1`);
    expect(String(res.headers["set-cookie"])).toMatch(/__Host-tz_slack=;/); // single use
    expect(calls.at(-1)).toMatchObject({ method: "oauth.v2.access", form: { code: "good", redirect_uri: `${testConfig.APP_ORIGIN}/v1/channels/slack/oauth/callback` } });
    expect(calls.at(-1)!.form.client_secret).toBeUndefined(); // credentials only in the Authorization header
    const [row] = await connections(ws);
    expect(row).toMatchObject({ external_tenant_id: "T0ACME", status: "active", settings: { team_name: "Acme Corp", bot_user_id: "U0BOT", app_id: "A0APP", installed_by: alice } });
    expect(JSON.stringify(row.settings)).not.toContain("xoxb");
    expect(Buffer.from(row.credentials_enc).toString("utf8")).not.toContain(BOT_TOKEN);
    expect(JSON.parse(vault.open(row.credentials_enc, connectionContext(ws, row.id)))).toEqual({ bot_token: BOT_TOKEN });
    expect(() => vault.open(row.credentials_enc, connectionContext(ws2, row.id))).toThrow();
    const status = await app.inject({ url: "/v1/channels/slack", headers: auth(alice, ws) });
    expect(status.json().connection).toMatchObject({ team_id: "T0ACME", team_name: "Acme Corp", bot_user_id: "U0BOT", status: "active" });
    expect(status.body).not.toContain("xoxb");
    const audit = await t.owner.query("SELECT action, metadata FROM audit_log WHERE workspace_id = $1 AND action = 'slack.connected'", [ws]);
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(audit.rows[0].metadata)).not.toContain("xoxb");
  });

  it("the same state cannot be used twice (the cookie is gone)", async () => {
    const { url } = await start();
    expect(outcome(await callback(`code=good&state=${url.searchParams.get("state")}`, null))).toBe("?error=invalid_state");
  });

  it("re-installing the same Slack workspace refreshes the token; a different one is refused", async () => {
    let s = await start();
    expect(outcome(await callback(`code=good&state=${s.url.searchParams.get("state")}`, s.cookie.value))).toBe("?connected=1");
    expect(await connections(ws)).toHaveLength(1);
    s = await start();
    expect(outcome(await callback(`code=team2&state=${s.url.searchParams.get("state")}`, s.cookie.value))).toBe("?error=other_team");
  });

  it("a Slack workspace connected elsewhere cannot be claimed (and is not uninstalled); enterprise installs are refused", async () => {
    const uninstalls = calls.filter((c) => c.method === "apps.uninstall").length;
    let s = await start(alice, ws2);
    expect(outcome(await callback(`code=good&state=${s.url.searchParams.get("state")}`, s.cookie.value))).toBe("?error=taken");
    expect(calls.filter((c) => c.method === "apps.uninstall").length).toBe(uninstalls);
    expect((await connections(ws2)).filter((c) => c.status === "active")).toHaveLength(0);
    s = await start(alice, ws2);
    expect(outcome(await callback(`code=enterprise&state=${s.url.searchParams.get("state")}`, s.cookie.value))).toBe("?error=enterprise");
    s = await start(alice, ws2);
    expect(outcome(await callback(`code=used&state=${s.url.searchParams.get("state")}`, s.cookie.value))).toBe("?error=slack_error");
  });

  it("disconnect revokes at Slack with the stored token, deletes it, disables the channels and is audited", async () => {
    const [conn] = await connections(ws);
    await t.owner.query("INSERT INTO channel_endpoints (id, workspace_id, connection_id, kind, external_id, name) VALUES ($1, $2, $3, 'slack_channel', 'C0SUPPORT', 'support')", [newId("channelEndpoint"), ws, conn.id]);
    expect((await app.inject({ method: "DELETE", url: "/v1/channels/slack", headers: auth(bob, ws) })).statusCode).toBe(403);
    expect((await app.inject({ method: "DELETE", url: "/v1/channels/slack", headers: auth(alice, ws) })).statusCode).toBe(204);
    expect(calls.at(-1)).toMatchObject({ method: "apps.uninstall", form: { token: BOT_TOKEN, client_id: CLIENT_ID } });
    const [after] = await connections(ws);
    expect(after).toMatchObject({ status: "revoked", credentials_enc: null });
    const eps = await t.owner.query("SELECT status FROM channel_endpoints WHERE connection_id = $1", [conn.id]);
    expect(eps.rows.map((r) => r.status)).toEqual(["disabled"]);
    expect((await app.inject({ url: "/v1/channels/slack", headers: auth(alice, ws) })).json().connection).toBeNull();
    const audit = await t.owner.query("SELECT action FROM audit_log WHERE workspace_id = $1 AND action LIKE 'slack.%' ORDER BY created_at", [ws]);
    expect(audit.rows.map((r) => r.action)).toEqual(["slack.connected", "slack.connected", "slack.disconnected"]);
    // Now the other workspace may connect this Slack workspace.
    const s = await start(alice, ws2);
    expect(outcome(await callback(`code=good&state=${s.url.searchParams.get("state")}`, s.cookie.value))).toBe("?connected=1");
  });

  it("the connection is tenant-isolated; without a Slack app the API says so", async () => {
    expect((await app.inject({ url: "/v1/channels/slack", headers: auth(alice, ws) })).json().connection).toBeNull();
    expect((await app.inject({ url: "/v1/channels/slack", headers: auth(alice, ws2) })).json().connection.team_id).toBe("T0ACME");
    const plain = await buildApp({ config: testConfig, database: t.database, email: t.email });
    expect((await plain.inject({ url: "/v1/channels/slack", headers: auth(alice, ws) })).json()).toMatchObject({ configured: false, connection: null }); // its earlier disconnect is still pending erasure (ADR-044)
    expect((await plain.inject({ method: "POST", url: "/v1/channels/slack/install", headers: auth(alice, ws) })).statusCode).toBe(409);
    await plain.close();
  });

  it("configuration: Slack needs both client values and an encryption keyring; https in production", () => {
    const base = { DATABASE_URL: "postgres://a@b/c" };
    expect(() => loadConfig({ ...base, SLACK_CLIENT_ID: CLIENT_ID })).toThrow(/together/);
    const slack = { SLACK_CLIENT_ID: CLIENT_ID, SLACK_CLIENT_SECRET: CLIENT_SECRET, SLACK_SIGNING_SECRET: "slack-signing-secret-0123" };
    expect(() => loadConfig({ ...base, SLACK_CLIENT_ID: CLIENT_ID, SLACK_CLIENT_SECRET: CLIENT_SECRET, TOKEN_ENCRYPTION_KEYS: KEYS })).toThrow(/SLACK_SIGNING_SECRET together/);
    expect(() => loadConfig({ ...base, ...slack })).toThrow(/TOKEN_ENCRYPTION_KEYS/);
    expect(() => loadConfig({ ...base, ...slack, TOKEN_ENCRYPTION_KEYS: "k1:dG9vLXNob3J0" })).toThrow(/32 bytes/);
    expect(() => loadConfig({ ...base, ...slack, TOKEN_ENCRYPTION_KEYS: KEYS })).not.toThrow();
  });
});

describe("Slack channels (T-304b)", () => {
  const list = (who = alice) => app.inject({ url: "/v1/channels/slack/channels", headers: auth(who, ws2) });
  const put = (channels: unknown[], who = alice) => app.inject({ method: "PATCH", url: "/v1/channels/slack/channels", headers: auth(who, ws2), payload: { channels } });
  let account = "";

  it("lists the channels Slack shows the bot (all pages, archived hidden), with the stored token", async () => {
    expect((await list(bob)).statusCode).toBe(404); // not a member of this workspace
    await t.owner.query("INSERT INTO memberships (id, workspace_id, user_id, role) VALUES ($1, $2, $3, 'agent')", [newId("membership"), ws2, bob]);
    expect((await list(bob)).statusCode).toBe(403); // a member, but not an admin
    const res = await list();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ truncated: false, data: [
      { slack_channel_id: "C0SHARED", name: "acme-support", is_private: false, is_member: true, is_ext_shared: true, endpoint: null },
      { slack_channel_id: "C0GENERAL", name: "general", is_private: false, is_member: false, is_ext_shared: false, endpoint: null },
      { slack_channel_id: "G0PRIVATE", name: "support-team", is_private: true, is_member: true, is_ext_shared: false, endpoint: null },
    ] });
    const listCalls = calls.filter((c) => c.method === "conversations.list");
    expect(listCalls.at(-1)!.auth).toBe(`Bearer ${BOT_TOKEN}`);
    expect(listCalls.at(-1)!.form).toMatchObject({ types: "public_channel,private_channel", exclude_archived: "true", cursor: "page2" });
  });

  it("enables channels in bulk with a type and customer account; names come from Slack; audited", async () => {
    account = (await app.inject({ method: "POST", url: "/v1/accounts", headers: auth(alice, ws2), payload: { name: "Acme Inc" } })).json().id;
    const res = await put([
      { slack_channel_id: "C0SHARED", enabled: true, endpoint_type: "customer", default_account_id: account },
      { slack_channel_id: "G0PRIVATE", enabled: true, endpoint_type: "internal" },
    ]);
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data[0]).toMatchObject({ slack_channel_id: "C0SHARED", endpoint: { endpoint_type: "customer", default_account_id: account, status: "active" } });
    expect(data.find((c: { slack_channel_id: string }) => c.slack_channel_id === "G0PRIVATE").endpoint).toMatchObject({ endpoint_type: "internal", default_account_id: null });
    const rows = await t.owner.query("SELECT external_id, name, endpoint_type FROM channel_endpoints WHERE workspace_id = $1 AND kind = 'slack_channel' ORDER BY external_id", [ws2]);
    expect(rows.rows).toEqual([{ external_id: "C0SHARED", name: "acme-support", endpoint_type: "customer" }, { external_id: "G0PRIVATE", name: "support-team", endpoint_type: "internal" }]);
    const audit = await t.owner.query("SELECT metadata FROM audit_log WHERE workspace_id = $1 AND action = 'slack.channels_updated'", [ws2]);
    expect(audit.rows[0].metadata.changes).toHaveLength(2);
    expect((await put([{ slack_channel_id: "C0SHARED", enabled: true, name: "spoofed" }])).statusCode).toBe(422); // names are not accepted from the client
  });

  it("refuses: a shared channel as internal/triage, channels Slack does not list, unknown accounts", async () => {
    for (const type of ["internal", "triage"]) {
      const res = await put([{ slack_channel_id: "C0SHARED", enabled: true, endpoint_type: type }]);
      expect(res.statusCode, type).toBe(422);
      expect(res.json().error.message).toBe("A channel shared with another organisation cannot be internal or triage.");
    }
    expect((await put([{ slack_channel_id: "C0NOTINSLACK", enabled: true }])).statusCode).toBe(422);
    expect((await put([{ slack_channel_id: "C0ARCHIVED", enabled: true }])).statusCode).toBe(422);
    expect((await put([{ slack_channel_id: "C0GENERAL", enabled: true, endpoint_type: "customer", default_account_id: "acc_01JXXXXXXXXXXXXXXXXXXXXXXX" }])).statusCode).toBe(422);
    const types = await t.owner.query("SELECT endpoint_type FROM channel_endpoints WHERE workspace_id = $1 AND external_id = 'C0SHARED'", [ws2]);
    expect(types.rows[0].endpoint_type).toBe("customer"); // unchanged
  });

  it("disabling keeps the channel's history but stops it; re-enabling restores it", async () => {
    let res = await put([{ slack_channel_id: "G0PRIVATE", enabled: false }]);
    expect(res.json().data.find((c: { slack_channel_id: string }) => c.slack_channel_id === "G0PRIVATE").endpoint.status).toBe("disabled");
    res = await put([{ slack_channel_id: "G0PRIVATE", enabled: true }]);
    expect(res.json().data.find((c: { slack_channel_id: string }) => c.slack_channel_id === "G0PRIVATE").endpoint).toMatchObject({ status: "active", endpoint_type: "internal" });
  });

  it("Slack rate limits and revoked access come back as clear errors", async () => {
    slackMode = "ratelimited";
    try {
      const res = await list();
      expect(res.statusCode).toBe(429);
      expect(res.json().error.message).toBe("Slack is limiting requests; try again in 17 seconds.");
      slackMode = "revoked";
      const revoked = await list();
      expect(revoked.statusCode).toBe(409);
      expect(revoked.json().error.message).toMatch(/no longer accepts this connection/);
    } finally { slackMode = "normal"; }
    expect((await app.inject({ url: "/v1/channels/slack/channels", headers: auth(alice, ws) })).statusCode).toBe(409); // ws is disconnected
  });
});

