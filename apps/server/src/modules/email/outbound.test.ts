import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { schema, withWorkspace } from "@tickzy/db";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../app.ts";
import { loadConfig } from "../../config.ts";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { createPostmarkClient, PostmarkEmailTransport } from "../../lib/postmark.ts";
import { createDeliveryRegistry } from "../messages/delivery.ts";
import { deliverPendingMessage } from "../messages/service.ts";
import { QUEUE_RETRY_LIMIT } from "../../jobs/queue.ts";
import { createIngestRegistry } from "../ingest/channel.ts";
import { processInboundEvent } from "../ingest/processor.ts";
import { postmarkInboundChannel } from "./inbound-channel.ts";
import { emailDeliveryAdapter } from "./outbound-adapter.ts";
import type { PostmarkInbound } from "./parse.ts";

/** T-303a: email replies through Postmark + bounce/delivery/complaint webhooks (ADR-034), against a fake Postmark. */
const DOMAIN = "inbound.tickzy.test";
const FROM = "support@mail.tickzy.test";
const USER = "postmark-inbound";
const PASS = "a-very-long-random-webhook-password-123";
const TOKEN = "server-token-0123456789";

// Fake Postmark: records requests; answers per the next queued response (default: success).
const requests: { headers: http.IncomingHttpHeaders; body: Record<string, unknown> }[] = [];
const replies: { status: number; body: unknown }[] = [];
let fake: http.Server; let fakeUrl = "";
let n = 0;

let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance;
let alice: string; let ws: string; let otherWs: string;
let address = "";
const ingest = createIngestRegistry([postmarkInboundChannel({ inboundDomain: DOMAIN, username: USER, password: PASS })]);
let channels: ReturnType<typeof createDeliveryRegistry>;
const basic = `Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`;
let seq = 0;

function inbound(over: Partial<PostmarkInbound> & { headers?: Record<string, string>; to?: string } = {}): PostmarkInbound {
  const { headers, to, ...rest } = over;
  seq++;
  return {
    MessageID: `pm-in-${seq}-${Date.now()}`, FromFull: { Email: "hank@globex.com", Name: "Hank" }, ToFull: [{ Email: "support@acme.test" }],
    OriginalRecipient: to ?? address, Subject: "Export fails", TextBody: "Our export times out.", HtmlBody: "",
    Headers: Object.entries({ "Message-ID": `<in-${seq}@globex.com>`, "X-Spam-Tests": "DKIM_VALID_AU", ...headers }).map(([Name, Value]) => ({ Name, Value })),
    Attachments: [], ...rest,
  };
}
async function webhook(payload: unknown, extraHeaders: Record<string, string> = {}) {
  const res = await app.inject({ method: "POST", url: "/ingest/email", payload: JSON.stringify(payload), headers: { "content-type": "application/json", authorization: basic, ...extraHeaders } });
  expect(res.statusCode).toBe(200);
  const pending = await t.owner.query("SELECT id, workspace_id FROM inbound_events WHERE status = 'received' ORDER BY received_at");
  for (const ev of pending.rows) await processInboundEvent(t.database.db, ingest, { workspaceId: ev.workspace_id, inboundEventId: ev.id, finalAttempt: true }, () => undefined);
  return res.json();
}
const reply = async (issueId: string, body: string) => (await app.inject({ method: "POST", url: `/v1/issues/${issueId}/messages`, headers: auth(alice, ws), payload: { body, visibility: "public" } })).json();
const messageRow = async (id: string) => (await withWorkspace(t.database.db, { workspaceId: ws }, (tx) => tx.select().from(schema.messages).where(eq(schema.messages.id, id))))[0]!;
const byExternal = async (ext: string) => (await withWorkspace(t.database.db, { workspaceId: ws }, (tx) => tx.select().from(schema.messages).where(eq(schema.messages.externalId, ext))))[0];

beforeAll(async () => {
  fake = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      requests.push({ headers: req.headers, body: JSON.parse(raw || "{}") });
      const next = replies.shift() ?? { status: 200, body: { To: "x", SubmittedAt: new Date().toISOString(), MessageID: `pm-out-${++n}`, ErrorCode: 0, Message: "OK" } };
      res.writeHead(next.status, { "content-type": "application/json" });
      res.end(JSON.stringify(next.body));
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  t = await setupTestApp();
  const client = createPostmarkClient({ serverToken: TOKEN, baseUrl: fakeUrl });
  channels = createDeliveryRegistry([emailDeliveryAdapter({ db: t.database.db, client, fromAddress: FROM, inboundDomain: DOMAIN })]);
  app = await buildApp({ config: { ...testConfig, INBOUND_EMAIL_DOMAIN: DOMAIN }, database: t.database, email: new PostmarkEmailTransport(client, `"Tickzy" <${FROM}>`), ingest, channels });
  alice = await t.createUser("alice@example.com");
  const mk = async (slug: string, prefix: string) => (await app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: slug === "acme" ? "Acme Cloud" : slug, slug, issue_prefix: prefix } })).json().id as string;
  ws = await mk("acme", "ACME");
  otherWs = await mk("other", "OTH");
  address = (await app.inject({ method: "POST", url: "/v1/channels/email/addresses", headers: auth(alice, ws), payload: { name: "Support" } })).json().address;
});
afterAll(async () => { await app.close(); await t.teardown(); fake.closeAllConnections(); fake.close(); });

describe("email replies (T-303a)", () => {
  it("are queued for delivery and sent with threading headers, the reply-token Reply-To and the verified sender", async () => {
    expect((await app.inject({ url: "/v1/channels/delivery", headers: auth(alice, ws) })).json()).toEqual({ deliverable: ["email"] });
    await webhook(inbound({ Subject: "Export fails" }));
    const first = (await byExternal(`<in-${seq}@globex.com>`))!;
    const m = await reply(first.issueId!, "We are looking into it.");
    expect(m.delivery_state).toBe("pending");
    expect(await deliverPendingMessage(t.database.db, channels, { workspaceId: ws, messageId: m.id, retryCount: 0 })).toBe("sent");
    const sent = requests.at(-1)!;
    expect(sent.headers["x-postmark-server-token"]).toBe(TOKEN);
    const conv = (await withWorkspace(t.database.db, { workspaceId: ws }, (tx) => tx.select().from(schema.conversations).where(eq(schema.conversations.id, first.conversationId))))[0]!;
    const [local] = address.split("@");
    expect(sent.body).toMatchObject({
      To: "hank@globex.com", Subject: "Re: Export fails", TextBody: "We are looking into it.", MessageStream: "outbound", TrackOpens: false, TrackLinks: "None", Tag: "reply",
      ReplyTo: `${local}+${conv.replyToken}@${DOMAIN}`, Metadata: { workspace_id: ws, message_id: m.id },
    });
    expect(String(sent.body.From)).toMatch(/^".+ at Acme Cloud" <support@mail\.tickzy\.test>$/);
    const headers = Object.fromEntries((sent.body.Headers as { Name: string; Value: string }[]).map((h) => [h.Name, h.Value]));
    expect(headers).toEqual({ "Message-ID": `<${m.id}@mail.tickzy.test>`, "In-Reply-To": first.externalId, References: first.externalId });
    const row = await messageRow(m.id);
    expect(row).toMatchObject({ deliveryState: "sent", externalId: `<${m.id}@mail.tickzy.test>`, providerMessageId: `pm-out-${n}` });
  });

  it("the customer's answer threads back — through the reply token, and through In-Reply-To pointing at our Message-ID", async () => {
    const first = (await byExternal(`<in-${seq}@globex.com>`))!;
    const ours = (await withWorkspace(t.database.db, { workspaceId: ws }, (tx) => tx.select().from(schema.messages).where(eq(schema.messages.direction, "out"))))[0]!;
    await webhook(inbound({ Subject: "Re: Export fails", TextBody: "Thanks, any ETA?", headers: { "In-Reply-To": ours.externalId! } }));
    expect((await byExternal(`<in-${seq}@globex.com>`))!.issueId).toBe(first.issueId);
  });

  it("a rejected recipient (HTTP 422 / inactive) fails at once with a readable reason — no retries", async () => {
    await webhook(inbound({ Subject: "Bounced address", FromFull: { Email: "gone@globex.com" } }));
    const issueId = (await byExternal(`<in-${seq}@globex.com>`))!.issueId!;
    const m = await reply(issueId, "Hello?");
    replies.push({ status: 422, body: { ErrorCode: 406, Message: "You tried to send to a recipient that has been marked as inactive." } });
    expect(await deliverPendingMessage(t.database.db, channels, { workspaceId: ws, messageId: m.id, retryCount: 0 })).toBe("failed");
    const row = await messageRow(m.id);
    expect(row.deliveryState).toBe("failed");
    expect((row.meta as { delivery_error: string }).delivery_error).toMatch(/inactive/);
    const events = await withWorkspace(t.database.db, { workspaceId: ws }, (tx) => tx.select().from(schema.outbox).where(eq(schema.outbox.type, "message.delivery_failed")));
    expect(events.some((e) => (e.payload as { message_id: string }).message_id === m.id)).toBe(true);
  });

  it("transient errors (5xx, 429) are retried by the queue; after the last attempt the message fails with a generic reason", async () => {
    await webhook(inbound({ Subject: "Flaky provider" }));
    const issueId = (await byExternal(`<in-${seq}@globex.com>`))!.issueId!;
    const m = await reply(issueId, "Retry me");
    replies.push({ status: 503, body: { ErrorCode: 100, Message: "Maintenance" } });
    await expect(deliverPendingMessage(t.database.db, channels, { workspaceId: ws, messageId: m.id, retryCount: 0 })).rejects.toThrow(/Postmark HTTP 503/);
    expect((await messageRow(m.id)).deliveryState).toBe("pending");
    replies.push({ status: 429, body: { ErrorCode: 429, Message: "Rate limit" } });
    expect(await deliverPendingMessage(t.database.db, channels, { workspaceId: ws, messageId: m.id, retryCount: QUEUE_RETRY_LIMIT })).toBe("failed");
    expect((await messageRow(m.id)).meta).toMatchObject({ delivery_error: "The channel did not accept the message after several attempts." });
  });
});

describe("delivery events (bounce, delivery, spam complaint)", () => {
  it("a delivery records when the receiving server accepted it; a bounce marks the reply failed with the reason", async () => {
    await webhook(inbound({ Subject: "Bounce me" }));
    const issueId = (await byExternal(`<in-${seq}@globex.com>`))!.issueId!;
    const m = await reply(issueId, "Will bounce");
    await deliverPendingMessage(t.database.db, channels, { workspaceId: ws, messageId: m.id, retryCount: 0 });
    const providerId = (await messageRow(m.id)).providerMessageId!;
    await webhook({ RecordType: "Delivery", MessageID: providerId, Recipient: "hank@globex.com", DeliveredAt: "2026-11-27T10:00:00Z", Details: "250 OK" }, { "x-pm-webhook-trace-id": "trace-delivery-1" });
    expect((await messageRow(m.id)).meta).toMatchObject({ delivered_at: "2026-11-27T10:00:00Z" });
    const bounce = { RecordType: "Bounce", MessageID: providerId, Type: "HardBounce", TypeCode: 1, Email: "hank@globex.com", Description: "The server was unable to deliver your message (ex: unknown user, mailbox not found).", Inactive: true, Content: "FULL ORIGINAL EMAIL DUMP" };
    expect(await webhook(bounce, { "x-pm-webhook-trace-id": "trace-bounce-1" })).toEqual({ ok: true, duplicate: false });
    const row = await messageRow(m.id);
    expect(row.deliveryState).toBe("failed");
    expect((row.meta as { delivery_error: string }).delivery_error).toMatch(/^The email bounced \(HardBounce\): The server was unable/);
    expect(await webhook(bounce, { "x-pm-webhook-trace-id": "trace-bounce-1" })).toEqual({ ok: true, duplicate: true }); // Postmark retry
    const stored = await t.owner.query("SELECT payload::text AS p FROM inbound_events WHERE provider_event_id = 'trace:trace-bounce-1'");
    expect(stored.rows[0].p).not.toContain("FULL ORIGINAL EMAIL DUMP");
  });

  it("a spam complaint fails the message with an explanation", async () => {
    await webhook(inbound({ Subject: "Complaint" }));
    const issueId = (await byExternal(`<in-${seq}@globex.com>`))!.issueId!;
    const m = await reply(issueId, "Newsletter-ish");
    await deliverPendingMessage(t.database.db, channels, { workspaceId: ws, messageId: m.id, retryCount: 0 });
    await webhook({ RecordType: "SpamComplaint", MessageID: (await messageRow(m.id)).providerMessageId, Email: "hank@globex.com" }, { "x-pm-webhook-trace-id": "trace-spam-1" });
    expect((await messageRow(m.id)).meta).toMatchObject({ spam_complaint: true, delivery_error: expect.stringMatching(/marked this email as spam/) });
  });

  it("events for unknown messages are acknowledged and dropped; webhook credentials are required", async () => {
    const before = Number((await t.owner.query("SELECT count(*)::int AS n FROM inbound_events")).rows[0].n);
    expect(await webhook({ RecordType: "Bounce", MessageID: "not-ours", Email: "x@y.com" }, { "x-pm-webhook-trace-id": "trace-unknown" })).toEqual({ ok: true });
    expect(Number((await t.owner.query("SELECT count(*)::int AS n FROM inbound_events")).rows[0].n)).toBe(before);
    const unauth = await app.inject({ method: "POST", url: "/ingest/email", payload: JSON.stringify({ RecordType: "Bounce", MessageID: "x" }), headers: { "content-type": "application/json" } });
    expect(unauth.statusCode).toBe(401);
    expect(otherWs).toMatch(/^ws_/);
  });
});

describe("system email and configuration", () => {
  it("sign-in links go through Postmark (Tag system), never the console", async () => {
    const before = requests.length;
    await app.inject({ method: "POST", url: "/v1/auth/magic-link", payload: { email: "newbie@example.com" }, headers: { origin: testConfig.APP_ORIGIN } });
    const sent = requests.slice(before).find((r) => r.body.To === "newbie@example.com");
    expect(sent?.body).toMatchObject({ Tag: "system", From: `"Tickzy" <${FROM}>`, MessageStream: "outbound", TrackOpens: false, TrackLinks: "None" });
  });

  it("header values cannot be injected through subjects or names", async () => {
    const client = createPostmarkClient({ serverToken: TOKEN, baseUrl: fakeUrl });
    await client.send({ From: "\"A\r\nBcc: evil@x.com\" <a@b.com>", To: "c@d.com", Subject: "Hi\r\nBcc: evil@x.com", TextBody: "x" });
    expect(String(requests.at(-1)!.body.Subject)).not.toMatch(/[\r\n]/);
    expect(String(requests.at(-1)!.body.From)).not.toMatch(/[\r\n]/);
  });

  it("refuses EMAIL_TRANSPORT=postmark without a token or sender, and http API URLs in production", () => {
    const base = { DATABASE_URL: "postgres://a@b/c", NODE_ENV: "development" };
    expect(() => loadConfig({ ...base, EMAIL_TRANSPORT: "postmark" })).toThrow(/POSTMARK_SERVER_TOKEN/);
    expect(() => loadConfig({ ...base, EMAIL_TRANSPORT: "postmark", POSTMARK_SERVER_TOKEN: TOKEN, EMAIL_FROM_ADDRESS: FROM })).not.toThrow();
    expect(() => loadConfig({ ...base, NODE_ENV: "production", COOKIE_SECURE: "true", EMAIL_TRANSPORT: "postmark", POSTMARK_SERVER_TOKEN: TOKEN, EMAIL_FROM_ADDRESS: FROM, POSTMARK_API_URL: "http://evil.test" }))
      .toThrow(/https in production/);
  });
});

describe("formatted inbound email (T-302b, ADR-035)", () => {
  it("stores an allowlisted body_ast, serves it on the timeline, and counts blocked remote images", async () => {
    await webhook(inbound({ Subject: "Formatted", TextBody: "Export fails after 30s. Steps: Open export Run", HtmlBody: `<div>Export <b>fails</b> after <a href="https://status.globex.com/x" onclick="steal()">30s</a>.</div><ol><li>Open export</li><li>Run</li></ol><img src="https://tracker.example/p.gif"><script>alert(1)</script>` }));
    const m = (await byExternal(`<in-${seq}@globex.com>`))!;
    const issue = (await app.inject({ url: `/v1/issues/${m.issueId}`, headers: auth(alice, ws) })).json();
    const item = (await app.inject({ url: `/v1/issues/${issue.key}/timeline`, headers: auth(alice, ws) })).json().data.find((i: { kind: string; id: string }) => i.kind === "message" && i.id === m.id);
    expect(item.message.body.text).toBe("Export fails after 30s. Steps: Open export Run");
    expect(item.message.body.ast).toEqual({ v: 1, blocks: [
      { t: "p", c: [{ t: "text", v: "Export " }, { t: "text", v: "fails", m: ["b"] }, { t: "text", v: " after " }, { t: "link", href: "https://status.globex.com/x", c: [{ t: "text", v: "30s" }] }, { t: "text", v: "." }] },
      { t: "list", ordered: true, items: [[{ t: "p", c: [{ t: "text", v: "Open export" }] }], [{ t: "p", c: [{ t: "text", v: "Run" }] }]] },
    ] });
    expect(item.message.meta.images_blocked).toBe(1);
    expect(JSON.stringify(item.message)).not.toMatch(/steal|script|alert|tracker/);
  });
});

