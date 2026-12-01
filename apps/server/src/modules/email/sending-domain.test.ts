import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { newId } from "@tickzy/shared";
import { schema, withWorkspace } from "@tickzy/db";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../app.ts";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { createPostmarkClient } from "../../lib/postmark.ts";
import { createPostmarkAccountClient } from "../../lib/postmark-account.ts";
import { createDeliveryRegistry } from "../messages/delivery.ts";
import { deliverPendingMessage } from "../messages/service.ts";
import { createIngestRegistry } from "../ingest/channel.ts";
import { processInboundEvent } from "../ingest/processor.ts";
import { postmarkInboundChannel } from "./inbound-channel.ts";
import { emailDeliveryAdapter } from "./outbound-adapter.ts";

/** T-303b-1 (ADR-037): custom sending domains through a fake Postmark (Domains API + Email API). */
const DOMAIN = "inbound.tickzy.test";
const FROM = "support@mail.tickzy.test";
const USER = "postmark-inbound";
const PASS = "a-very-long-random-webhook-password-123";
const ACCOUNT_TOKEN = "account-token-0123456789";

// Fake Postmark account: a domain registry whose DNS "appears" when the test says so.
interface FakeDomain { ID: number; Name: string; dkimLive: boolean; cnameLive: boolean; verified: boolean; rpVerified: boolean }
const domains = new Map<number, FakeDomain>();
const dnsPublished = new Set<string>();
const requests: { method: string; url: string; token: string | undefined; body: Record<string, unknown> }[] = [];
let nextId = 1000;
const view = (d: FakeDomain) => ({
  ID: d.ID, Name: d.Name, DKIMVerified: d.verified, DKIMHost: d.verified ? `20261201pm._domainkey.${d.Name}` : "", DKIMTextValue: d.verified ? "k=rsa;p=LIVE" : "",
  DKIMPendingHost: d.verified ? "" : `20261201pm._domainkey.${d.Name}`, DKIMPendingTextValue: d.verified ? "" : "k=rsa;p=PENDING",
  ReturnPathDomain: `pm-bounces.${d.Name}`, ReturnPathDomainCNAMEValue: "pm.mtasv.net", ReturnPathDomainVerified: d.rpVerified, DKIMUpdateStatus: d.verified ? "Verified" : "Pending",
});
const fake = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : {};
    requests.push({ method: req.method!, url: req.url!, token: (req.headers["x-postmark-account-token"] ?? req.headers["x-postmark-server-token"]) as string | undefined, body });
    const send = (status: number, json: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(json)); };
    if (req.url === "/email") return send(200, { MessageID: `pm-${Math.random()}`, ErrorCode: 0, Message: "OK" });
    if (req.headers["x-postmark-account-token"] !== ACCOUNT_TOKEN) return send(401, { ErrorCode: 10, Message: "Bad token" });
    const [root, idPart, action, extra] = req.url!.split("/").slice(1);
    if (root !== "domains" || extra !== undefined) return send(404, {});
    const m = [req.url!, idPart && /^\d+$/.test(idPart) ? idPart : undefined, action] as const;
    if (req.method === "POST" && !m[1]) {
      if ([...domains.values()].some((d) => d.Name === body.Name)) return send(422, { ErrorCode: 512, Message: "Domain already exists." });
      const d = { ID: nextId++, Name: body.Name, dkimLive: false, cnameLive: false, verified: false, rpVerified: false };
      domains.set(d.ID, d);
      return send(200, view(d));
    }
    const d = domains.get(Number(m[1]));
    if (!d) return send(422, { ErrorCode: 510, Message: "This domain was not found." });
    if (req.method === "DELETE") { domains.delete(d.ID); return send(200, { ErrorCode: 0, Message: `Domain ${d.Name} removed.` }); }
    if (m[2] === "verifyDkim") { d.verified ||= dnsPublished.has(`txt:${d.Name}`); return send(200, view(d)); }
    if (m[2] === "verifyReturnPath") {
      if (!dnsPublished.has(`cname:${d.Name}`)) return send(422, { ErrorCode: 523, Message: "You need to add a CNAME record that points to the expected value." });
      d.rpVerified = true;
      return send(200, view(d));
    }
    return send(200, view(d));
  });
});

let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance;
let alice: string; let bob: string; let ws: string; let other: string; let address = "";
let channels: ReturnType<typeof createDeliveryRegistry>;
const ingest = createIngestRegistry([postmarkInboundChannel({ inboundDomain: DOMAIN, username: USER, password: PASS })]);
let seq = 0;

const call = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown, who = alice, workspace = ws) =>
  app.inject({ method, url: `/v1/channels/email/sending-domain${url}`, headers: auth(who, workspace), ...(payload ? { payload: payload as object } : {}) });

/** An inbound email + an agent reply, delivered; returns what Postmark received for the reply. */
async function replyAndSend() {
  seq++;
  const mid = `<sd-${seq}-${Date.now()}@globex.com>`;
  const p = { MessageID: `pm-sd-${seq}-${Date.now()}`, FromFull: { Email: "hank@globex.com", Name: "Hank" }, OriginalRecipient: address, Subject: `Domain ${seq}`, TextBody: "Hi",
    Headers: [{ Name: "Message-ID", Value: mid }, { Name: "X-Spam-Tests", Value: "DKIM_VALID_AU" }] };
  await app.inject({ method: "POST", url: "/ingest/email", payload: JSON.stringify(p), headers: { "content-type": "application/json", authorization: `Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}` } });
  const pending = await t.owner.query("SELECT id, workspace_id FROM inbound_events WHERE status = 'received'");
  for (const ev of pending.rows) await processInboundEvent(t.database.db, ingest, { workspaceId: ev.workspace_id, inboundEventId: ev.id, finalAttempt: true }, () => undefined);
  const [first] = await withWorkspace(t.database.db, { workspaceId: ws }, (tx) => tx.select().from(schema.messages).where(eq(schema.messages.externalId, mid)));
  const m = (await app.inject({ method: "POST", url: `/v1/issues/${first!.issueId}/messages`, headers: auth(alice, ws), payload: { body: "Looking", visibility: "public" } })).json();
  expect(await deliverPendingMessage(t.database.db, channels, { workspaceId: ws, messageId: m.id, retryCount: 0 })).toBe("sent");
  const sent = requests.filter((r) => r.url === "/email").at(-1)!.body;
  return { from: String(sent.From), messageId: (sent.Headers as { Name: string; Value: string }[]).find((h) => h.Name === "Message-ID")!.Value };
}

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  t = await setupTestApp();
  channels = createDeliveryRegistry([emailDeliveryAdapter({ db: t.database.db, client: createPostmarkClient({ serverToken: "server-token-0123456789", baseUrl: base }), fromAddress: FROM, inboundDomain: DOMAIN })]);
  app = await buildApp({ config: { ...testConfig, INBOUND_EMAIL_DOMAIN: DOMAIN, EMAIL_FROM_ADDRESS: FROM }, database: t.database, email: t.email, ingest, channels,
    postmarkAccount: createPostmarkAccountClient({ accountToken: ACCOUNT_TOKEN, baseUrl: base }) });
  alice = await t.createUser("alice@example.com");
  bob = await t.createUser("bob@example.com");
  const mk = async (slug: string, prefix: string) => (await app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: slug === "acme" ? "Acme Cloud" : slug, slug, issue_prefix: prefix } })).json().id as string;
  ws = await mk("acme", "ACME");
  other = await mk("other", "OTH");
  await t.owner.query("INSERT INTO memberships (id, workspace_id, user_id, role) VALUES ($1, $2, $3, 'agent')", [newId("membership"), ws, bob]);
  address = (await app.inject({ method: "POST", url: "/v1/channels/email/addresses", headers: auth(alice, ws), payload: { name: "Support" } })).json().address;
});
afterAll(async () => { await app.close(); await t.teardown(); fake.closeAllConnections(); fake.close(); });

describe("custom sending domains (T-303b-1)", () => {
  it("admins only; empty until added", async () => {
    expect((await call("GET", "", undefined, bob)).statusCode).toBe(403);
    expect((await call("POST", "", { domain: "acme-example.com" }, bob)).statusCode).toBe(403);
    expect((await call("GET", "")).json()).toEqual({ configured: true, domain: null });
  });

  it("refuses invalid, public, reserved domains and bad addresses — before contacting the provider", async () => {
    const before = requests.length;
    for (const [domain, issue] of [["not a domain", "invalid"], ["gmail.com", "public"], ["tickzy.test", "reserved"], ["x.inbound.tickzy.test", "reserved"], ["mail.tickzy.test", "reserved"]] as const) {
      const res = await call("POST", "", { domain });
      expect(res.statusCode, domain).toBe(422);
      expect(res.json().error.details[0].issue, domain).toBe(issue);
    }
    expect((await call("POST", "", { domain: "acme-example.com", from_local_part: "-bad" })).statusCode).toBe(422);
    expect(requests.length).toBe(before);
  });

  it("before verification replies still come from the default sender", async () => {
    expect((await replyAndSend()).from).toMatch(/<support@mail\.tickzy\.test>$/);
  });

  it("adding a domain registers it with Postmark (account token) and shows the DKIM + Return-Path records to publish", async () => {
    const res = await call("POST", "", { domain: "Acme-Example.com", from_local_part: "Help" });
    expect(res.statusCode).toBe(201);
    expect(requests.at(-1)).toMatchObject({ method: "POST", url: "/domains", token: ACCOUNT_TOKEN, body: { Name: "acme-example.com", ReturnPathDomain: "pm-bounces.acme-example.com" } });
    expect(res.json()).toMatchObject({
      domain: "acme-example.com", from_address: "help@acme-example.com", status: "pending", verified_at: null,
      dns_records: [
        { type: "TXT", host: "20261201pm._domainkey.acme-example.com", value: "k=rsa;p=PENDING", purpose: "dkim", verified: false },
        { type: "CNAME", host: "pm-bounces.acme-example.com", value: "pm.mtasv.net", purpose: "return_path", verified: false },
      ],
    });
    expect((await call("POST", "", { domain: "second-example.com" })).statusCode).toBe(409); // one per workspace
    const audit = await t.owner.query("SELECT action, metadata FROM audit_log WHERE workspace_id = $1 AND target_type = 'sending_domain'", [ws]);
    expect(audit.rows.map((r) => r.action)).toEqual(["sending_domain.created"]);
  });

  it("another workspace cannot claim the same domain (and does not learn whose it is); it cannot see ours", async () => {
    const res = await call("POST", "", { domain: "acme-example.com" }, alice, other);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe("This domain is already registered with Tickzy. If it is yours, contact support.");
    expect((await call("GET", "", undefined, alice, other)).json().domain).toBeNull();
  });

  it("verify: nothing published → still pending (a missing CNAME is not an error); unverified domains are never used", async () => {
    const res = await call("POST", "/verify");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "pending", verified_at: null });
    expect(res.json().last_checked_at).not.toBeNull();
    expect((await replyAndSend()).from).toMatch(/<support@mail\.tickzy\.test>$/);
  });

  it("once DKIM is verified, replies come from the workspace's own domain (From + Message-ID)", async () => {
    dnsPublished.add("txt:acme-example.com");
    let res = await call("POST", "/verify");
    expect(res.json()).toMatchObject({ status: "verified", dns_records: [{ type: "TXT", host: "20261201pm._domainkey.acme-example.com", value: "k=rsa;p=LIVE", verified: true }, { verified: false }] });
    expect(res.json().verified_at).not.toBeNull();
    dnsPublished.add("cname:acme-example.com");
    res = await call("POST", "/verify");
    expect(res.json().dns_records.map((r: { verified: boolean }) => r.verified)).toEqual([true, true]);
    const sent = await replyAndSend();
    expect(sent.from).toMatch(/^".+ at Acme Cloud" <help@acme-example\.com>$/);
    expect(sent.messageId).toMatch(/^<msg_[0-9A-Z]+@acme-example\.com>$/);
    const audit = await t.owner.query("SELECT action FROM audit_log WHERE workspace_id = $1 AND target_type = 'sending_domain' ORDER BY created_at", [ws]);
    expect(audit.rows.map((r) => r.action)).toEqual(["sending_domain.created", "sending_domain.verified"]); // second verify: no duplicate
  });

  it("the from address can change; removing the domain deletes it at Postmark and replies go back to the default sender", async () => {
    expect((await call("PATCH", "", { from_local_part: "support" })).json().from_address).toBe("support@acme-example.com");
    const id = [...domains.values()].find((d) => d.Name === "acme-example.com")!.ID;
    expect((await call("DELETE", "")).statusCode).toBe(204);
    expect(requests.at(-1)).toMatchObject({ method: "DELETE", url: `/domains/${id}` });
    expect(domains.has(id)).toBe(false);
    expect((await call("GET", "")).json().domain).toBeNull();
    expect((await replyAndSend()).from).toMatch(/<support@mail\.tickzy\.test>$/);
    const audit = await t.owner.query("SELECT action FROM audit_log WHERE workspace_id = $1 AND target_type = 'sending_domain' ORDER BY created_at", [ws]);
    expect(audit.rows.map((r) => r.action)).toEqual(["sending_domain.created", "sending_domain.verified", "sending_domain.updated", "sending_domain.removed"]);
  });

  it("a domain deleted by hand at Postmark can still be removed here", async () => {
    await call("POST", "", { domain: "gone-example.com" });
    domains.clear();
    expect((await call("DELETE", "")).statusCode).toBe(204);
  });

  it("without the account token the feature says so (409), instead of failing", async () => {
    const plain = await buildApp({ config: { ...testConfig, INBOUND_EMAIL_DOMAIN: DOMAIN }, database: t.database, email: t.email });
    const get = await plain.inject({ url: "/v1/channels/email/sending-domain", headers: auth(alice, ws) });
    expect(get.json()).toEqual({ configured: false, domain: null });
    expect((await plain.inject({ method: "POST", url: "/v1/channels/email/sending-domain", headers: auth(alice, ws), payload: { domain: "x-example.com" } })).statusCode).toBe(409);
    await plain.close();
  });

  it("sending_domains is tenant-isolated (RLS)", async () => {
    await call("POST", "", { domain: "iso-example.com" });
    const fromOther = await withWorkspace(t.database.db, { workspaceId: other }, (tx) => tx.select().from(schema.sendingDomains));
    expect(fromOther).toEqual([]);
    expect(await withWorkspace(t.database.db, { workspaceId: ws }, (tx) => tx.select().from(schema.sendingDomains))).toHaveLength(1);
  });
});
