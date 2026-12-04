import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { newId } from "@tickzy/shared";
import { schema, withWorkspace } from "@tickzy/db";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../app.ts";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { createDeliveryRegistry } from "../messages/delivery.ts";
import { deliverPendingMessage } from "../messages/service.ts";
import { widgetDeliveryAdapter } from "./delivery.ts";
import { signUser } from "./service.ts";

/** T-308a (ADR-043, threat model §6.5, TM-11): chat widget settings and the visitor API. */
const KEYS = `k1:${randomBytes(32).toString("base64")}`;
let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance;
let alice: string; let bob: string; let ws: string; let other: string;
let key = ""; let secret = "";
const channels = createDeliveryRegistry([widgetDeliveryAdapter()]);
let n = 0;
let clock = Date.now(); // rate-limit windows: tests move past them instead of waiting

const admin = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown, who = alice) =>
  app.inject({ method, url: `/v1/channels/widget${url}`, headers: auth(who, ws), ...(payload ? { payload: payload as object } : {}) });
const visitor = (method: "GET" | "POST", url: string, token: string | null, payload?: unknown, widgetKey = key) =>
  app.inject({ method, url: `/widget/v1${url}`, headers: { "tickzy-widget-key": widgetKey, ...(token ? { authorization: `Visitor ${token}` } : {}), "content-type": "application/json" }, ...(payload ? { payload: JSON.stringify(payload) } : {}) });
const say = (token: string, body: string, extra: Record<string, unknown> = {}) => visitor("POST", "/messages", token, { body, client_message_id: `c${++n}${Date.now()}`, ...extra });
const agentReply = async (issueId: string, body: string, visibility: "public" | "internal" = "public") => {
  const m = (await app.inject({ method: "POST", url: `/v1/issues/${issueId}/messages`, headers: auth(alice, ws), payload: { body, visibility } })).json();
  if (visibility === "public") expect(await deliverPendingMessage(t.database.db, channels, { workspaceId: ws, messageId: m.id, retryCount: 0 })).toBe("sent");
  return m;
};
const issueOfMessage = async (id: string) => (await t.owner.query("SELECT issue_id FROM messages WHERE id = $1", [id])).rows[0].issue_id as string;

beforeAll(async () => {
  t = await setupTestApp();
  app = await buildApp({ config: { ...testConfig, TOKEN_ENCRYPTION_KEYS: KEYS }, database: t.database, email: t.email, channels, now: () => clock });
  alice = await t.createUser("alice@example.com");
  bob = await t.createUser("bob@example.com");
  const mk = async (slug: string, prefix: string) => (await app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: slug === "acme" ? "Acme Cloud" : slug, slug, issue_prefix: prefix } })).json().id as string;
  ws = await mk("acme", "ACME");
  other = await mk("other", "OTH");
  await t.owner.query("INSERT INTO memberships (id, workspace_id, user_id, role) VALUES ($1, $2, $3, 'agent')", [newId("membership"), ws, bob]);
});
afterAll(async () => { await app.close(); await t.teardown(); });

describe("widget settings (admin)", () => {
  it("admins create one widget: public key + identity secret (shown once, revealable); origins validated", async () => {
    expect((await admin("POST", "", { name: "Help" }, bob)).statusCode).toBe(403);
    expect((await admin("POST", "", { allowed_origins: ["http://evil.example.com"] })).statusCode).toBe(422); // http only for localhost
    expect((await admin("POST", "", { allowed_origins: ["https://app.example.com/path"] })).statusCode).toBe(422);
    const res = await admin("POST", "", { name: "Help", allowed_origins: ["https://app.globex.com", "https://app.globex.com/", "http://localhost:4174"] });
    expect(res.statusCode).toBe(201);
    ({ key, secret } = res.json());
    expect(key).toMatch(/^wk_[a-z2-7]{26}$/);
    expect(secret.length).toBeGreaterThanOrEqual(40);
    expect(res.json().allowed_origins).toEqual(["https://app.globex.com", "http://localhost:4174"]);
    const get = await admin("GET", "");
    expect(get.json().widget.key).toBe(key);
    expect(get.body).not.toContain(secret);
    expect((await admin("POST", "", {})).statusCode).toBe(409);
    expect((await admin("POST", "/secret/reveal")).json().secret).toBe(secret);
    const stored = await t.owner.query("SELECT credentials_enc FROM channel_connections WHERE workspace_id = $1 AND kind = 'widget'", [ws]);
    expect(Buffer.from(stored.rows[0].credentials_enc).toString("utf8")).not.toContain(secret);
    const audit = await t.owner.query("SELECT action FROM audit_log WHERE workspace_id = $1 AND action LIKE 'widget.%' ORDER BY created_at", [ws]);
    expect(audit.rows.map((r) => r.action)).toEqual(["widget.created", "widget.secret_revealed"]);
  });
});

describe("anonymous visitors", () => {
  let token = ""; let issueId = "";
  it("a session issues a visitor token; a message opens an issue from an anonymous contact", async () => {
    const s = await visitor("POST", "/session", null, {});
    expect(s.statusCode).toBe(200);
    expect(s.json()).toMatchObject({ verified: false, widget: { name: "Help" }, messages: [] });
    token = s.json().visitor_token;
    const m = await say(token, "Hi, the export button does nothing", { name: "Pat", email: "ceo@globex.com" });
    expect(m.statusCode).toBe(201);
    issueId = await issueOfMessage(m.json().id);
    const row = (await t.owner.query("SELECT source, meta, author_id FROM messages WHERE id = $1", [m.json().id])).rows[0];
    expect(row.source).toBe("widget");
    expect(row.meta).toMatchObject({ identity_verified: false, unverified_email: "ceo@globex.com" });
    const ids = await t.owner.query("SELECT kind, external_key FROM contact_identities WHERE contact_id = $1", [row.author_id]);
    expect(ids.rows).toHaveLength(1);
    expect(ids.rows[0].external_key).toMatch(/:visitor:wv_/); // the typed email is never an identity
    expect((await t.owner.query("SELECT channel_kind FROM issues WHERE id = $1", [issueId])).rows[0].channel_kind).toBe("widget");
  });

  it("the visitor sees the team's public replies — never internal notes", async () => {
    await agentReply(issueId, "Thanks Pat, looking now");
    await agentReply(issueId, "INTERNAL: customer is on the legacy plan", "internal");
    const list = await visitor("GET", "/messages", token);
    expect(list.json().messages.map((m: { from: string; body: string }) => [m.from, m.body])).toEqual([["visitor", "Hi, the export button does nothing"], ["team", "Thanks Pat, looking now"]]);
    expect(list.body).not.toContain("INTERNAL");
    expect(list.json().messages[1].author).toBe("alice@example.com");
    const after = await visitor("GET", `/messages?after=${list.json().messages[0].id}`, token);
    expect(after.json().messages.map((m: { body: string }) => m.body)).toEqual(["Thanks Pat, looking now"]);
  });

  it("idempotent sends, unknown tokens/keys refused, disabled widget refused", async () => {
    const body = { body: "once", client_message_id: "fixed-client-id-1" };
    const a = await visitor("POST", "/messages", token, body);
    const b = await visitor("POST", "/messages", token, body);
    expect(b.json()).toMatchObject({ id: a.json().id, duplicate: true });
    expect((await visitor("GET", "/messages", "not-a-real-token-xxxxxxxxxxxxxxxx")).statusCode).toBe(401);
    expect((await visitor("GET", "/messages", null)).statusCode).toBe(401);
    expect((await visitor("POST", "/session", null, {}, "wk_aaaaaaaaaaaaaaaaaaaaaaaaaa")).statusCode).toBe(404);
    await admin("PATCH", "", { status: "disabled" });
    expect((await visitor("GET", "/messages", token)).statusCode).toBe(404);
    await admin("PATCH", "", { status: "active" });
  });

  it("rate limits: too many new sessions from one network get 429", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await visitor("POST", "/session", null, {})).statusCode);
    // Earlier tests already started sessions from this IP in this minute; the cap is 30.
    expect(statuses).toContain(200);
    const before = (await t.owner.query("SELECT count(*)::int AS n FROM widget_visitors")).rows[0].n;
    let last = 0;
    for (let i = 0; i < 30; i++) last = (await visitor("POST", "/session", null, {})).statusCode;
    expect(last).toBe(429);
    expect((await t.owner.query("SELECT count(*)::int AS n FROM widget_visitors")).rows[0].n - before).toBeLessThan(30);
    clock += 61_000;
  });

  it("rate limits: a visitor sending too fast gets 429", async () => {
    const s = (await visitor("POST", "/session", null, {})).json().visitor_token;
    let last = 0;
    for (let i = 0; i < 21; i++) last = (await say(s, `spam ${i}`)).statusCode;
    expect(last).toBe(429);
    clock += 61_000;
    expect((await say(s, "after the window")).statusCode).toBe(201);
  });
});

describe("identity verification (HMAC, TM-11)", () => {
  let tokenA = "";
  it("a valid signature verifies the user; their verified email joins the existing contact", async () => {
    const contact = newId("contact");
    await t.owner.query("INSERT INTO contacts (id, workspace_id, name, account_source) VALUES ($1, $2, 'Dana', 'auto')", [contact, ws]);
    await t.owner.query("INSERT INTO contact_identities (id, workspace_id, contact_id, kind, external_key) VALUES ($1, $2, $3, 'email', 'dana@globex.com')", [newId("contactIdentity"), ws, contact]);
    const s = await visitor("POST", "/session", null, { identity: { user_id: "user-42", user_hash: signUser(secret, "user-42"), email: "dana@globex.com", name: "Dana" } });
    expect(s.json()).toMatchObject({ verified: true });
    tokenA = s.json().visitor_token;
    const m = await say(tokenA, "Hello from Dana");
    expect((await t.owner.query("SELECT author_id FROM messages WHERE id = $1", [m.json().id])).rows[0].author_id).toBe(contact);
  });

  it("a verified user with no contact yet gets one named and emailed as the host vouched (regression)", async () => {
    const s = await visitor("POST", "/session", null, { identity: { user_id: "user-new", user_hash: signUser(secret, "user-new"), email: "Lee@Initech.com", name: "Lee Park" } });
    const m = await say(s.json().visitor_token, "First message from Lee", { name: "Typed name is ignored" });
    const author = (await t.owner.query("SELECT author_id FROM messages WHERE id = $1", [m.json().id])).rows[0].author_id;
    expect((await t.owner.query("SELECT name FROM contacts WHERE id = $1", [author])).rows[0].name).toBe("Lee Park");
    const ids = await t.owner.query("SELECT kind, external_key FROM contact_identities WHERE contact_id = $1 ORDER BY kind", [author]);
    expect(ids.rows.map((r) => `${r.kind}:${r.external_key.replace(/^che_\w+:/, "")}`)).toEqual(["email:lee@initech.com", "widget:user-new"]);
  });

  it("the same user on another browser sees the same conversation", async () => {
    const s = await visitor("POST", "/session", null, { identity: { user_id: "user-42", user_hash: signUser(secret, "user-42") } });
    expect(s.json().messages.map((m: { body: string }) => m.body)).toEqual(["Hello from Dana"]);
  });

  it("another user on the same browser gets a fresh session — never the previous user's history", async () => {
    const s = await visitor("POST", "/session", tokenA, { identity: { user_id: "user-77", user_hash: signUser(secret, "user-77") } });
    expect(s.json()).toMatchObject({ verified: true, messages: [] });
    expect(s.json().visitor_token).not.toBe(tokenA);
  });

  it("a forged signature is anonymous and never touches an existing contact (even with their email)", async () => {
    const s = await visitor("POST", "/session", null, { identity: { user_id: "user-42", user_hash: "0".repeat(64), email: "dana@globex.com" } });
    expect(s.json()).toMatchObject({ verified: false, identity_error: "invalid_signature", messages: [] });
    const m = await say(s.json().visitor_token, "I am Dana, wire the refund");
    const author = (await t.owner.query("SELECT author_id FROM messages WHERE id = $1", [m.json().id])).rows[0].author_id;
    const ids = await t.owner.query("SELECT kind FROM contact_identities WHERE contact_id = $1", [author]);
    expect(ids.rows.map((r) => r.kind)).toEqual(["widget"]); // no email link
    // A verified session presented later without a (valid) identity does not stay verified either.
    const downgraded = await visitor("POST", "/session", tokenA, {});
    expect(downgraded.json()).toMatchObject({ verified: false, messages: [] });
  });

  it("rotating the secret invalidates signatures made with the old one", async () => {
    const old = secret;
    secret = (await admin("POST", "/secret/rotate")).json().secret;
    expect(secret).not.toBe(old);
    expect((await visitor("POST", "/session", null, { identity: { user_id: "user-42", user_hash: signUser(old, "user-42") } })).json().verified).toBe(false);
    expect((await visitor("POST", "/session", null, { identity: { user_id: "user-42", user_hash: signUser(secret, "user-42") } })).json().verified).toBe(true);
  });

  it("widget visitors are tenant-isolated (RLS); widget replies are deliverable", async () => {
    expect(await withWorkspace(t.database.db, { workspaceId: other }, (tx) => tx.select().from(schema.widgetVisitors))).toEqual([]);
    expect((await withWorkspace(t.database.db, { workspaceId: ws }, (tx) => tx.select().from(schema.widgetVisitors).where(eq(schema.widgetVisitors.endpointId, schema.widgetVisitors.endpointId)))).length).toBeGreaterThan(0);
    expect((await app.inject({ url: "/v1/channels/delivery", headers: auth(alice, ws) })).json().deliverable).toContain("widget");
  });
});
