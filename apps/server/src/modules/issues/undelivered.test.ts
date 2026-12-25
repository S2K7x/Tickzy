import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema, withWorkspace, type Tx } from "@tickzy/db";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../app.ts";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { QUEUE_RETRY_LIMIT } from "../../jobs/queue.ts";
import { createDeliveryRegistry, PermanentDeliveryError, type ChannelAdapter } from "../messages/delivery.ts";
import { recordInboundMessage } from "../messages/inbound.ts";
import { deliverPendingMessage } from "../messages/service.ts";
import { postmarkInboundChannel } from "../email/inbound-channel.ts";
import type { StoredInboundEvent } from "../ingest/channel.ts";
import { runSlaChecks } from "../sla/checker.ts";
import { failDelivery, isTurn, isUndelivered, turnAt, turnsOf } from "./undelivered.ts";

/** T-303b-2a (ADR-057): a reply the customer never got hands the turn, and the response clocks, back to the team. */
let refuse: Error | null = null;
let sent = 0;
const adapter: ChannelAdapter = { kind: "email", async deliver() { if (refuse) throw refuse; sent++; return { externalId: `<out-${sent}@t>`, providerMessageId: `pm-${sent}` }; } };
const channels = createDeliveryRegistry([adapter]);
const email = postmarkInboundChannel({ inboundDomain: "in.test", username: "u", password: "p" });
let t: Awaited<ReturnType<typeof setupTestApp>>;
let app: FastifyInstance;
let alice: string; let ws: string; let other: string;
let n = 0;

const inWs = <T>(fn: (tx: Tx) => Promise<T>, w = ws) => withWorkspace(t.database.db, { workspaceId: w }, fn);
const api = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown, w = ws) => app.inject({ method, url, headers: auth(alice, w), ...(payload ? { payload: payload as object } : {}) });
const q = async (text: string, params: unknown[] = []) => (await t.owner.query(text, params)).rows;
const customer = (thread: string, body = "Help") => inWs((tx) => recordInboundMessage(tx, ws, { channel: "email", threadKey: thread, externalId: `<in${++n}@c>`, sender: { kind: "email", key: "hank@globex.com", name: "Hank" }, body }));
const reply = async (issueId: string, body = "On it") => { const r = await api("POST", `/v1/issues/${issueId}/messages`, { body, visibility: "public" }); expect(r.statusCode, r.body).toBe(201); return r.json() as { id: string; created_at: string }; };
const deliver = (messageId: string, retryCount = 0) => deliverPendingMessage(t.database.db, channels, { workspaceId: ws, messageId, retryCount });
const refused = async (messageId: string) => { refuse = new PermanentDeliveryError("The address is inactive."); try { return await deliver(messageId); } finally { refuse = null; } };
const retry = async (id: string) => { const r = await api("POST", `/v1/messages/${id}/retry`); expect(r.statusCode, r.body).toBe(200); };
const report = async (messageId: string, over: Record<string, unknown>) => {
  const [m] = await q("SELECT provider_message_id AS p FROM messages WHERE id = $1", [messageId]);
  return inWs((tx) => email.process(tx, { workspaceId: ws, endpointId: null, providerEventId: `e${++n}`, payload: { RecordType: "Bounce", MessageID: m!.p, Type: "HardBounce", ...over } } as unknown as StoredInboundEvent));
};
const issue = async (id: string) => (await inWs((tx) => tx.select().from(schema.issues).where(eq(schema.issues.id, id))))[0]!;
const message = async (id: string) => (await inWs((tx) => tx.select().from(schema.messages).where(eq(schema.messages.id, id))))[0]!;
const timers = async (id: string) => q("SELECT metric, state, started_at, due_at FROM sla_targets WHERE issue_id = $1 ORDER BY created_at, id", [id]);
const statusEvents = async (id: string) => (await q("SELECT data->>'reason' AS r FROM issue_events WHERE issue_id = $1 AND type = 'issue.status_changed' ORDER BY id", [id])).map((r) => r.r);
const thread = () => `t-${++n}`;

beforeAll(async () => {
  t = await setupTestApp();
  app = await buildApp({ config: testConfig, database: t.database, email: t.email, channels });
  alice = await t.createUser("alice@example.com");
  ws = (await api("POST", "/v1/workspaces", { name: "Acme", slug: "acme", issue_prefix: "ACME" })).json().id;
  other = (await api("POST", "/v1/workspaces", { name: "Other", slug: "other", issue_prefix: "OTH" })).json().id;
  expect((await api("POST", "/v1/sla/policies", { name: "All", targets: { first_response: { minutes: 60 }, next_response: { minutes: 30 }, resolution: { minutes: 600 } } })).statusCode).toBe(201);
});
afterAll(async () => { await app.close(); await t.teardown(); });

describe("which messages count (pure)", () => {
  const at = new Date("2026-12-25T10:00:00Z");
  const m = (deliveryState: "sent" | "failed" | "pending" | null, meta = {}, visibility: "public" | "internal" = "public") => ({ visibility, direction: "out" as const, deliveryState, meta, createdAt: at });
  it("undelivered replies, notes and automated mail do not; a reply marked as spam did arrive", () => {
    expect([m("sent"), m("pending"), m(null), m("failed", { spam_complaint: true })].map(isTurn)).toEqual([true, true, true, true]);
    expect([m("failed"), m("sent", { automated: true }), m("sent", {}, "internal")].map(isTurn)).toEqual([false, false, false]);
    expect(isUndelivered(m("failed", { spam_complaint: true }))).toBe(false);
  });
  it("a reply sent again counts from then, and takes its place in the order", () => {
    const again = m("sent", { retried_at: "2026-12-25T12:00:00.000Z" });
    const later = { ...m("sent"), createdAt: new Date("2026-12-25T11:00:00Z") };
    expect(turnAt(again).toISOString()).toBe("2026-12-25T12:00:00.000Z");
    expect(turnsOf([again, later])).toEqual([later, again]);
  });
});

describe("an undelivered reply (ADR-057)", () => {
  it("refused by the provider: our turn again, not answered yet, and the first response clock runs from its start", async () => {
    const { issueId } = await customer(thread());
    const [clock] = await timers(issueId);
    const m = await reply(issueId);
    expect(await issue(issueId)).toMatchObject({ statusCategory: "waiting_on_customer", firstResponseAt: new Date(m.created_at) });
    expect((await timers(issueId)).map((x) => x.state)).toEqual(["achieved", "paused"]);
    const before = (await issue(issueId)).version;
    expect(await refused(m.id)).toBe("failed");
    const after = await issue(issueId);
    expect(after).toMatchObject({ statusCategory: "waiting_on_us", firstResponseAt: null, lastTeamMessageAt: null });
    expect(after.version).toBeGreaterThan(before);
    const now = await timers(issueId);
    expect(now.map((x) => [x.metric, x.state])).toEqual([["first_response", "running"], ["resolution", "running"]]);
    expect(now[0]!.due_at).toEqual(clock!.due_at);
    expect(await statusEvents(issueId)).toEqual(["team_replied", "reply_undelivered"]);
    const [ev] = await q("SELECT actor_type, data FROM issue_events WHERE issue_id = $1 AND data->>'reason' = 'reply_undelivered'", [issueId]);
    expect(ev).toMatchObject({ actor_type: "system", data: { automation: "reply_undelivered", from: { category: "waiting_on_customer" }, to: { category: "waiting_on_us" } } });
    expect(await q("SELECT 1 FROM outbox WHERE type = 'message.delivery_failed' AND payload->>'message_id' = $1", [m.id])).toHaveLength(1);
  });

  it("the last failed attempt after outages does the same; earlier attempts change nothing", async () => {
    const { issueId } = await customer(thread());
    const m = await reply(issueId);
    refuse = new Error("503");
    await expect(deliver(m.id)).rejects.toThrow("503");
    expect((await issue(issueId)).statusCategory).toBe("waiting_on_customer");
    expect(await deliver(m.id, QUEUE_RETRY_LIMIT)).toBe("failed");
    refuse = null;
    expect((await issue(issueId)).statusCategory).toBe("waiting_on_us");
  });

  it("a bounce of a later reply reopens only the wait it had answered", async () => {
    const key = thread();
    const { issueId } = await customer(key);
    const first = await reply(issueId);
    await deliver(first.id);
    await customer(key, "And now?");
    const second = await reply(issueId, "Friday");
    await deliver(second.id);
    expect(await report(second.id, {})).toBe("processed");
    expect(await issue(issueId)).toMatchObject({ statusCategory: "waiting_on_us", firstResponseAt: new Date(first.created_at), lastTeamMessageAt: new Date(first.created_at) });
    expect((await timers(issueId)).map((x) => [x.metric, x.state])).toEqual([["first_response", "achieved"], ["resolution", "running"], ["next_response", "running"]]);
    // A second report about the same reply changes nothing.
    const { version } = await issue(issueId);
    await report(second.id, { Type: "SoftBounce" });
    expect((await issue(issueId)).version).toBe(version);
    expect((await message(second.id)).meta).toMatchObject({ bounce: { type: "HardBounce" } });
    expect(await q("SELECT payload FROM outbox WHERE type = 'message.delivery_failed' AND payload->>'message_id' = $1", [second.id])).toEqual([{ payload: { message_id: second.id, issue_id: issueId, reason: "Bounce" } }]);
  });

  it("an owed clock whose deadline passed meanwhile is a breach", async () => {
    const { issueId } = await customer(thread());
    const m = await reply(issueId);
    await deliver(m.id);
    await q("UPDATE sla_targets SET started_at = now() - interval '3 hours' WHERE issue_id = $1 AND metric = 'first_response'", [issueId]);
    await report(m.id, {});
    await runSlaChecks(t.database.db);
    expect((await timers(issueId))[0]).toMatchObject({ metric: "first_response", state: "breached" });
  });

  it("does not take the turn back when a later reply in the conversation stands, but the failed one still answered nothing", async () => {
    const { issueId } = await customer(thread());
    const [a, b] = [await reply(issueId, "One"), await reply(issueId, "Two")];
    await deliver(b.id);
    await refused(a.id);
    expect(await issue(issueId)).toMatchObject({ statusCategory: "waiting_on_customer", firstResponseAt: new Date(b.created_at) });
    expect((await timers(issueId))[0]).toMatchObject({ metric: "first_response", state: "achieved" });
    await report(b.id, {}); // now neither arrived
    expect(await issue(issueId)).toMatchObject({ statusCategory: "waiting_on_us", firstResponseAt: null });
  });

  it("on a merged issue, a later reply to somebody else does not cover for it", async () => {
    const mail = await customer(thread());
    const chat = await customer(thread(), "Same problem");
    const m = await reply(mail.issueId);
    await deliver(m.id);
    await reply(chat.issueId);
    expect((await api("POST", `/v1/issues/${chat.issueId}/merge`, { issue: mail.issueId })).statusCode).toBe(200);
    expect((await issue(chat.issueId)).statusCategory).toBe("waiting_on_customer");
    await report(m.id, {});
    expect((await issue(chat.issueId)).statusCategory).toBe("waiting_on_us");
    expect((await issue(mail.issueId)).statusCategory).toBe("closed");
  });

  it("leaves a status somebody chose: resolved and blocked", async () => {
    for (const category of ["resolved", "blocked"]) {
      const { issueId } = await customer(thread());
      const m = await reply(issueId);
      await deliver(m.id);
      const [status] = await q("SELECT id FROM statuses WHERE workspace_id = $1 AND category = $2 AND is_default", [ws, category]);
      expect((await api("PATCH", `/v1/issues/${issueId}`, { status_id: status!.id })).statusCode).toBe(200);
      await report(m.id, {});
      const after = await issue(issueId);
      expect(after.statusCategory).toBe(category);
      expect(after.firstResponseAt === null, category).toBe(category === "blocked");
      expect((await message(m.id)).deliveryState).toBe("failed");
    }
  });

  it("a spam complaint and automatic answers are not lost replies", async () => {
    const { issueId } = await customer(thread());
    const m = await reply(issueId);
    await deliver(m.id);
    for (const Type of ["AutoResponder", "Subscribe", "Unsubscribe", "AddressChange"]) expect(await report(m.id, { Type })).toBe("ignored");
    expect((await message(m.id)).deliveryState).toBe("sent");
    expect(await report(m.id, { RecordType: "SpamComplaint", Type: undefined })).toBe("processed");
    expect(await message(m.id)).toMatchObject({ deliveryState: "failed", meta: { spam_complaint: true } });
    expect(await issue(issueId)).toMatchObject({ statusCategory: "waiting_on_customer", firstResponseAt: new Date(m.created_at) });
  });

  it("sending it again counts as the reply, from then; if that fails too, it is our turn once more", async () => {
    const { issueId } = await customer(thread());
    const m = await reply(issueId);
    await deliver(m.id);
    const old = (await message(m.id)).providerMessageId;
    await report(m.id, {});
    await retry(m.id);
    const again = await message(m.id);
    expect(again).toMatchObject({ deliveryState: "pending", providerMessageId: null });
    expect(old).toMatch(/^pm-/); // a late report about the first attempt no longer finds the message
    expect(Object.keys(again.meta)).toEqual(["retried_at"]);
    const at = new Date(again.meta.retried_at as string);
    expect(at.getTime()).toBeGreaterThan(new Date(m.created_at).getTime());
    expect(await issue(issueId)).toMatchObject({ statusCategory: "waiting_on_customer", firstResponseAt: at });
    expect((await timers(issueId))[0]).toMatchObject({ state: "achieved" });
    await refused(m.id);
    expect(await issue(issueId)).toMatchObject({ statusCategory: "waiting_on_us", firstResponseAt: null });
    expect((await timers(issueId))[0]).toMatchObject({ state: "running" });
    await retry(m.id);
    expect(await deliver(m.id)).toBe("sent");
    expect((await issue(issueId)).statusCategory).toBe("waiting_on_customer");
    expect(await statusEvents(issueId)).toEqual(["team_replied", "reply_undelivered", "team_replied", "reply_undelivered", "team_replied"]);
  });

  it("the SLA policy preview replays the same story", async () => {
    const { issueId } = await customer(thread());
    const m = await reply(issueId);
    await deliver(m.id);
    const outcomes = async () => {
      const r = await api("POST", "/v1/sla/policies/preview", { policy: { name: "Draft", targets: { first_response: { minutes: 60 }, resolution: { minutes: 600 } } }, position: 0 });
      expect(r.statusCode, r.body).toBe(200);
      return r.json().data.find((i: { id: string }) => i.id === issueId).outcomes.map((o: { outcome: string }) => o.outcome);
    };
    expect(await outcomes()).toEqual(["met", "paused"]);
    await report(m.id, {});
    expect(await outcomes()).toEqual(["running", "running"]);
    // Sent again two hours later than the 60 minutes allowed: missed, although the first attempt was in time.
    await retry(m.id);
    expect(await outcomes()).toEqual(["met", "paused"]);
    await q("UPDATE issues SET created_at = created_at - interval '3 hours' WHERE id = $1", [issueId]);
    await q("UPDATE messages SET created_at = created_at - interval '3 hours' WHERE issue_id = $1", [issueId]);
    expect((await outcomes())[0]).toBe("missed");
  });

  it("a merge racing the bounce neither deadlocks nor loses the turn", async () => {
    for (let i = 0; i < 8; i++) {
      const [a, b] = [await customer(thread()), await customer(thread())];
      const m = await reply(b.issueId);
      await deliver(m.id);
      await reply(a.issueId);
      const [r] = await Promise.all([api("POST", `/v1/issues/${a.issueId}/merge`, { issue: b.issueId }), report(m.id, {})]);
      expect(r.statusCode, r.body).toBe(200);
      expect(await issue(a.issueId)).toMatchObject({ statusCategory: "waiting_on_us" });
    }
  });

  it("cannot touch another workspace's message", async () => {
    const { issueId } = await customer(thread());
    const m = await reply(issueId);
    expect(await inWs((tx) => failDelivery(tx, other, m.id, { reason: "x", from: ["pending", "sent"] }), other)).toBe(false);
    expect((await message(m.id)).deliveryState).toBe("pending");
    expect((await issue(issueId)).statusCategory).toBe("waiting_on_customer");
  });
});
