import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../app.ts";
import { MemoryEmailTransport } from "../../lib/email.ts";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { createDeliveryRegistry } from "../messages/delivery.ts";
import { deliverPendingMessage } from "../messages/service.ts";
import { registerConsumers, WIDGET_NOTIFY_QUEUE, WIDGET_REPLY_QUEUE, type OutboxJob } from "../../jobs/consumers.ts";
import type { JobHandler, JobQueue } from "../../jobs/queue.ts";
import { widgetDeliveryAdapter } from "./delivery.ts";
import { notifyUnseenReplies, widgetReplyToCheck } from "./notify.ts";
import { signUser } from "./service.ts";

/** T-308c (ADR-043, TM-11): unseen widget replies are emailed only to host-verified addresses, once, with unsubscribe. */
const WIDGET = "http://widget.localhost:3000";
const HOST = "widget.localhost:3000";
let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance;
let alice = ""; let ws = ""; let key = ""; let secret = "";
const channels = createDeliveryRegistry([widgetDeliveryAdapter()]);
const mail = new MemoryEmailTransport();
let n = 0;

const visitor = (method: "GET" | "POST", url: string, token: string | null, payload?: object) =>
  app.inject({ method, url: `/widget/v1${url}`, headers: { host: HOST, "tickzy-widget-key": key, ...(token ? { authorization: `Visitor ${token}` } : {}) }, ...(payload ? { payload } : {}) });
async function verified(userId: string, email?: string) {
  const s = await visitor("POST", "/session", null, { identity: { user_id: userId, user_hash: signUser(secret, userId), ...(email ? { email } : {}), name: `User ${userId}` } });
  return s.json().visitor_token as string;
}
async function say(token: string, body: string, extra: object = {}) {
  const m = (await visitor("POST", "/messages", token, { body, client_message_id: `cid${++n}x${Date.now()}`, ...extra })).json();
  const row = (await t.owner.query("SELECT issue_id, conversation_id FROM messages WHERE id = $1", [m.id])).rows[0];
  return { issueId: row.issue_id as string, conversationId: row.conversation_id as string };
}
async function reply(issueId: string, body: string, visibility: "public" | "internal" = "public") {
  const m = (await app.inject({ method: "POST", url: `/v1/issues/${issueId}/messages`, headers: auth(alice, ws), payload: { body, visibility } })).json();
  if (visibility === "public") await deliverPendingMessage(t.database.db, channels, { workspaceId: ws, messageId: m.id, retryCount: 0 });
  return m.id as string;
}
const notify = (conversationId: string) => notifyUnseenReplies(t.database.db, mail, { workspaceId: ws, conversationId, widgetOrigin: WIDGET });

beforeAll(async () => {
  t = await setupTestApp();
  app = await buildApp({ config: { ...testConfig, TOKEN_ENCRYPTION_KEYS: `k1:${randomBytes(32).toString("base64")}`, WIDGET_ORIGIN: WIDGET }, database: t.database, email: t.email, channels });
  alice = await t.createUser("alice@example.com");
  ws = (await app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: "Acme Cloud", slug: "acme", issue_prefix: "ACME" } })).json().id;
  ({ key, secret } = (await app.inject({ method: "POST", url: "/v1/channels/widget", headers: auth(alice, ws), payload: { allowed_origins: ["https://app.globex.com"] } })).json());
});
afterAll(async () => { await app.close(); await t.teardown(); });

describe("widget email fallback", () => {
  it("an unseen reply is emailed once to the host-verified address, with the reply and an unsubscribe link", async () => {
    const tok = await verified("u1", "Dana@Globex.com");
    const { issueId, conversationId } = await say(tok, "Export fails");
    await reply(issueId, "We fixed the export, please retry.");
    await reply(issueId, "INTERNAL: was a cache bug", "internal");
    mail.sent.length = 0;
    expect(await notify(conversationId)).toBe("sent");
    expect(mail.sent).toHaveLength(1);
    const e = mail.sent[0]!;
    expect(e.to).toBe("dana@globex.com");
    expect(e.subject).toBe("New reply from Acme Cloud");
    expect(e.text).toContain("We fixed the export, please retry.");
    expect(e.text).not.toContain("INTERNAL");
    expect(e.text).toContain(`${WIDGET}/widget/unsubscribe?w=${ws}&t=`);
    expect(e.text).toMatch(/unsubscribe\?w=ws_\w+&t=[a-z2-7]{32}\n/);
    expect(await notify(conversationId)).toBe("nothing_unseen"); // never twice for the same replies
  });

  it("several unseen replies → one email; a reply seen in the open chat → no email", async () => {
    const tok = await verified("u2", "lee@initech.com");
    const { issueId, conversationId } = await say(tok, "Two questions");
    await reply(issueId, "Answer one");
    await reply(issueId, "Answer two");
    mail.sent.length = 0;
    expect(await notify(conversationId)).toBe("sent");
    expect(mail.sent[0]!.subject).toBe("New replies from Acme Cloud");
    expect(mail.sent[0]!.text).toMatch(/Answer one[\s\S]*Answer two/);
    await reply(issueId, "Answer three");
    expect((await visitor("GET", "/messages?seen=1", tok)).statusCode).toBe(200);
    expect(await notify(conversationId)).toBe("nothing_unseen");
    await reply(issueId, "Answer four");
    await visitor("GET", "/messages", tok); // polled while closed: not seen
    expect(await notify(conversationId)).toBe("sent");
    expect(mail.sent.at(-1)!.text).toContain("Answer four");
    expect(mail.sent.at(-1)!.text).not.toContain("Answer three");
  });

  it("anonymous visitors are never emailed, even with a typed address; verified users without email neither", async () => {
    const anon = (await visitor("POST", "/session", null, {})).json().visitor_token;
    const a = await say(anon, "Hi", { email: "victim@example.com" });
    await reply(a.issueId, "Hello there");
    expect(await notify(a.conversationId)).toBe("anonymous");
    const noEmail = await say(await verified("u3"), "Hi");
    await reply(noEmail.issueId, "Hello u3");
    expect(await notify(noEmail.conversationId)).toBe("no_email");
    expect(mail.sent.some((e) => e.to === "victim@example.com")).toBe(false);
  });

  it("concurrent checks send exactly one email", async () => {
    const { issueId, conversationId } = await say(await verified("u4", "kim@umbrella.com"), "Race");
    await reply(issueId, "Reply for the race");
    // A slow mail provider keeps each check's transaction open, so the checks genuinely overlap.
    const slow = new MemoryEmailTransport();
    const send = slow.send.bind(slow);
    slow.send = async (m) => { await new Promise((r) => setTimeout(r, 150)); await send(m); };
    const check = () => notifyUnseenReplies(t.database.db, slow, { workspaceId: ws, conversationId, widgetOrigin: WIDGET });
    const outcomes = await Promise.all([check(), check(), check()]);
    expect(outcomes.filter((o) => o === "sent")).toHaveLength(1);
    expect(slow.sent).toHaveLength(1);
  });

  it("unsubscribe: the link only asks; the button stops further emails; bad tokens are refused", async () => {
    const { issueId, conversationId } = await say(await verified("u5", "pat@hooli.com"), "Unsub");
    await reply(issueId, "First reply");
    mail.sent.length = 0;
    await notify(conversationId);
    const link = new URL(/http:\S+unsubscribe\S+/.exec(mail.sent[0]!.text)![0]);
    const page = await app.inject({ url: `${link.pathname}${link.search}`, headers: { host: HOST } });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain(`<form method="post" action="/widget/unsubscribe?w=${ws}&amp;t=`);
    expect(page.headers["content-security-policy"]).toContain("form-action 'self'");
    await reply(issueId, "Second reply");
    expect(await notify(conversationId)).toBe("sent"); // opening the link alone changed nothing
    await reply(issueId, "Third reply");
    const post = await app.inject({ method: "POST", url: `${link.pathname}${link.search}`, headers: { host: HOST, origin: WIDGET, "content-type": "application/x-www-form-urlencoded" }, payload: "" });
    expect(post.statusCode).toBe(200);
    expect(post.body).toContain("You will no longer get emails about this chat.");
    expect(await notify(conversationId)).toBe("opted_out");
    const bad = await app.inject({ method: "POST", url: `/widget/unsubscribe?w=${ws}&t=${"a".repeat(32)}`, headers: { host: HOST, "content-type": "application/x-www-form-urlencoded" }, payload: "" });
    expect(bad.statusCode).toBe(404);
    expect((await app.inject({ url: `${link.pathname}${link.search}` })).statusCode).toBe(404); // not on the app's host
  });

  it("the worker schedules a delayed check for delivered widget replies only", async () => {
    const { issueId } = await say(await verified("u6", "sam@stark.com"), "Schedule");
    const replyId = await reply(issueId, "Scheduled reply");
    const noteId = await reply(issueId, "note", "internal");
    expect(await widgetReplyToCheck(t.database.db, ws, noteId)).toBeNull();
    const handlers = new Map<string, JobHandler<unknown>>();
    const sent: { queue: string; data: unknown; startAfter: unknown }[] = [];
    const queue = { work: async (q: string, h: JobHandler<unknown>) => { handlers.set(q, h); }, send: async (q: string, data: unknown, o: { startAfter?: unknown } = {}) => { sent.push({ queue: q, data, startAfter: o.startAfter }); return "id"; } } as unknown as JobQueue;
    await registerConsumers({ database: t.database, queue, channels, widgetEmail: { email: mail, widgetOrigin: WIDGET, delayMs: 120_000 }, log: () => {} }).start();
    const job = (messageId: string) => ({ id: "j", queue: WIDGET_REPLY_QUEUE, retryCount: 0, data: { event_id: 1, workspace_id: ws, type: "message.delivered", payload: { message_id: messageId }, created_at: "" } satisfies OutboxJob });
    const before = Date.now();
    await handlers.get(WIDGET_REPLY_QUEUE)!(job(replyId));
    await handlers.get(WIDGET_REPLY_QUEUE)!(job(noteId));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.queue).toBe(WIDGET_NOTIFY_QUEUE);
    expect(Number(sent[0]!.startAfter)).toBeGreaterThanOrEqual(before + 120_000);
  });
});
