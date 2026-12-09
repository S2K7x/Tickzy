import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { newId } from "@tickzy/shared";
import { eq } from "drizzle-orm";
import { schema, withWorkspace } from "@tickzy/db";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { runSlaChecks } from "../sla/checker.ts";
import { changeStatus } from "../issues/domain.ts";
import { registerConsumers, NOTIFY_EMAIL_QUEUE, type OutboxJob } from "../../jobs/consumers.ts";
import type { EmailMessage } from "../../lib/email.ts";
import { notifySlaEvent } from "./service.ts";
import { sendNotificationEmail } from "./email.ts";

// T-402b-3a (ADR-048): every new SLA notification is also emailed to its recipient unless they opted out; one-click
// unsubscribe by token without signing in. Driven by the real checker, notify consumer and email consumer.
let t: Awaited<ReturnType<typeof setupTestApp>>;
let alice: string; let bob: string; let vera: string; let carl: string;
let ws: string; let otherWs: string;
const mem: Record<string, string> = {};
const M = 60_000;
const APP = new URL(testConfig.APP_ORIGIN).origin;
const api = (method: "GET" | "POST" | "PATCH", url: string, u: string, payload?: unknown, w = ws) =>
  t.app.inject({ method, url, headers: auth(u, w), ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
const inWs = <T>(fn: (tx: Parameters<Parameters<typeof withWorkspace>[2]>[0]) => Promise<T>, w = ws) => withWorkspace(t.database.db, { workspaceId: w }, fn);
const unsubscribe = (payload: Record<string, unknown>) =>
  t.app.inject({ method: "POST", url: "/v1/notification-preferences/unsubscribe", headers: { origin: APP }, payload });

/** The real email consumer, run against a captured job (as pg-boss would call it). */
let emailHandler: (job: { data: OutboxJob; retryCount: number }) => Promise<void>;
let lastOutbox = 0;
/** Runs every SLA announcement and every resulting notification.created through the real consumers. */
async function deliver(): Promise<void> {
  const rows = async (types: string[]) => (await t.owner.query("SELECT id, workspace_id, type, payload, created_at FROM outbox WHERE id > $1 AND type = ANY($2) ORDER BY id", [lastOutbox, types])).rows as { id: string; workspace_id: string; type: string; payload: Record<string, unknown> }[];
  const before = lastOutbox;
  for (const r of await rows(["sla.warning", "sla.breached"])) {
    await notifySlaEvent(t.database.db, { workspaceId: r.workspace_id, type: r.type, payload: r.payload });
  }
  lastOutbox = before;
  for (const r of await rows(["notification.created"])) {
    await emailHandler({ data: { event_id: Number(r.id), workspace_id: r.workspace_id, type: r.type, payload: r.payload, created_at: "" }, retryCount: 0 });
  }
  lastOutbox = Number((await t.owner.query<{ m: string }>("SELECT coalesce(max(id), 0) AS m FROM outbox")).rows[0]!.m);
}
const create = async (title: string, extra: Record<string, unknown> = {}, w = ws, u = alice) => {
  const res = await api("POST", "/v1/issues", u, { title, priority: "urgent", ...extra }, w);
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; key: string };
};
/** Issue created now → warned at 5 min (50 %) → breached at 10 min, by the real checker. */
async function warnAndBreach(): Promise<void> {
  const start = Date.now();
  await runSlaChecks(t.database.db, new Date(start + 6 * M));
  await deliver();
  await runSlaChecks(t.database.db, new Date(start + 11 * M));
  await deliver();
}
const mails = (to: string) => t.email.sent.filter((m) => m.to === to);

beforeAll(async () => {
  t = await setupTestApp();
  [alice, bob, vera, carl] = await Promise.all(["alice", "bob", "vera", "carl"].map((n) => t.createUser(`${n}@example.com`))) as [string, string, string, string];
  const mk = async (slug: string, prefix: string, u = alice) => (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(u), payload: { name: slug, slug, issue_prefix: prefix } })).json().id as string;
  ws = await mk("acme", "ACME");
  otherWs = await mk("other", "OTH", carl);
  await inWs(async (tx) => {
    await tx.insert(schema.memberships).values([
      { id: newId("membership"), workspaceId: ws, userId: bob, role: "agent" },
      { id: newId("membership"), workspaceId: ws, userId: vera, role: "viewer" },
    ]);
    for (const m of await tx.select().from(schema.memberships)) mem[m.userId] = m.id;
  });
  for (const [w, u] of [[ws, alice], [otherWs, carl]] as const) {
    expect((await api("POST", "/v1/sla/policies", u, { name: "Urgent", conditions: { priority: ["urgent"] }, targets: { first_response: { minutes: 10 } }, warn_percent: 50 }, w)).statusCode).toBe(201);
  }
  const handlers: Record<string, (job: { data: OutboxJob; retryCount: number }) => Promise<void>> = {};
  const queue = { work: async (name: string, fn: never) => { handlers[name] = fn; }, send: async () => null };
  const { subscriptions, start } = registerConsumers({ database: t.database, queue: queue as never, channels: {} as never, notifyEmail: { email: t.email, appOrigin: APP }, log: () => undefined });
  await start();
  expect(subscriptions.queuesFor("notification.created")).toContain(NOTIFY_EMAIL_QUEUE);
  emailHandler = handlers[NOTIFY_EMAIL_QUEUE]!;
  lastOutbox = Number((await t.owner.query<{ m: string }>("SELECT coalesce(max(id), 0) AS m FROM outbox")).rows[0]!.m);
});
afterAll(async () => { await t.teardown(); });
beforeEach(() => { t.email.sent.length = 0; });

describe("SLA notification emails (FR-5.4)", () => {
  it("emails each new notification to its recipient once: headline, issue link, settings and unsubscribe links", async () => {
    const issue = await create("Checkout is down", { assignee_membership_id: mem[bob] });
    await warnAndBreach();
    const sent = mails("bob@example.com");
    expect(sent.map((m) => m.subject)).toEqual([`[${issue.key}] SLA due soon · first response`, `[${issue.key}] SLA breached · first response`]);
    const breach = sent[1]!;
    expect(breach.text).toContain(`${issue.key}: Checkout is down`);
    expect(breach.text).toMatch(/The first response target was due \d{4}-\d\d-\d\d \d\d:\d\d UTC\./);
    expect(breach.text).toContain(`${APP}/inbox?issue=${issue.id}`);
    expect(breach.text).toContain(`${APP}/settings/notifications`);
    // The token travels in the fragment (never in server logs or Referer).
    const link = /(\S+)\/unsubscribe#w=(ws_\w+)&t=[a-z2-7]{32}\n/.exec(breach.text);
    expect([link?.[1], link?.[2]]).toEqual([APP, ws]);
    expect(t.email.sent.length).toBe(2); // only the assignee; nobody else was notified
    const asBob = await withWorkspace(t.database.db, { workspaceId: ws, userId: bob }, (tx) => tx.select().from(schema.notifications).where(eq(schema.notifications.issueId, issue.id)));
    expect(asBob.every((n) => n.emailedAt)).toBe(true);

    // At-least-once queue: replaying every job sends nothing more.
    lastOutbox = 0;
    await deliver();
    expect(t.email.sent.length).toBe(2);
  });

  it("unassigned → admins and agents are emailed, never viewers; other workspaces are untouched", async () => {
    await create("Nobody owns this");
    await create("Elsewhere", {}, otherWs, carl);
    await warnAndBreach();
    expect(mails("alice@example.com").length).toBe(2);
    expect(mails("bob@example.com").length).toBe(2);
    expect(mails("vera@example.com")).toEqual([]);
    expect(mails("carl@example.com").map((m) => m.subject)).toEqual(["[OTH-1] SLA due soon · first response", "[OTH-1] SLA breached · first response"]);
  });

  it("a member turns SLA emails off and on in this workspace only; in-app notifications continue", async () => {
    expect((await api("GET", "/v1/notification-preferences", bob)).json()).toEqual({ email_sla: true, slack_sla: true, email: "bob@example.com", slack_connected: false });
    expect((await api("PATCH", "/v1/notification-preferences", bob, { email_sla: false })).json()).toEqual({ email_sla: false, slack_sla: true, email: "bob@example.com", slack_connected: false });
    expect((await api("GET", "/v1/notification-preferences", bob)).json()).toMatchObject({ email_sla: false });
    expect((await api("GET", "/v1/notification-preferences", alice)).json()).toMatchObject({ email_sla: true }); // personal
    const issue = await create("Bob opted out", { assignee_membership_id: mem[bob] });
    await warnAndBreach();
    expect(mails("bob@example.com")).toEqual([]);
    const inApp = (await api("GET", "/v1/notifications", bob)).json() as { data: { issue: { id: string } }[] };
    expect(inApp.data.filter((n) => n.issue.id === issue.id).length).toBe(2);
    expect((await api("PATCH", "/v1/notification-preferences", bob, { email_sla: true })).statusCode).toBe(200);

    // Validation, API tokens (preferences belong to people), non-members.
    for (const body of [{}, { email_sla: "no" }, { email_sla: true, extra: 1 }]) {
      expect((await api("PATCH", "/v1/notification-preferences", bob, body)).statusCode).toBe(422);
    }
    const tok = (await api("POST", "/v1/api-tokens", alice, { name: "ci", scopes: ["issues:read"], expires_in_days: 30 })).json().token as string;
    expect((await t.app.inject({ url: "/v1/notification-preferences", headers: { authorization: `Bearer ${tok}` } })).statusCode).toBe(403);
    expect((await api("GET", "/v1/notification-preferences", carl)).statusCode).toBe(404);
  });

  it("the unsubscribe link works without signing in, only with its workspace, and only turns SLA emails off", async () => {
    await create("For the link", { assignee_membership_id: mem[alice] });
    await warnAndBreach();
    const link = /\/unsubscribe#w=(ws_\w+)&t=([a-z2-7]{32})/.exec(mails("alice@example.com")[0]!.text)!;
    const [, w, token] = link as unknown as [string, string, string];
    expect(w).toBe(ws);
    // Wrong token, wrong workspace, malformed input → 404/422; nothing changes.
    expect((await unsubscribe({ workspace_id: ws, token: "a".repeat(32) })).statusCode).toBe(404);
    expect((await unsubscribe({ workspace_id: otherWs, token })).statusCode).toBe(404);
    expect((await unsubscribe({ workspace_id: "nope", token })).statusCode).toBe(404);
    expect((await unsubscribe({ workspace_id: ws, token: "x".repeat(65) })).statusCode).toBe(422);
    expect((await api("GET", "/v1/notification-preferences", alice)).json()).toMatchObject({ email_sla: true });
    // Cross-site form posts are refused (Origin allow-list).
    expect((await t.app.inject({ method: "POST", url: "/v1/notification-preferences/unsubscribe", headers: { origin: "https://evil.example" }, payload: { workspace_id: ws, token } })).statusCode).toBe(403);

    const ok = await unsubscribe({ workspace_id: ws, token });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ unsubscribed: true });
    expect((await unsubscribe({ workspace_id: ws, token })).statusCode).toBe(200); // repeatable (link clicked twice)
    expect((await api("GET", "/v1/notification-preferences", alice)).json()).toMatchObject({ email_sla: false });
    expect((await api("GET", "/v1/notification-preferences", bob)).json()).toMatchObject({ email_sla: true }); // only hers
    t.email.sent.length = 0;
    await create("After unsubscribing", { assignee_membership_id: mem[alice] });
    await warnAndBreach();
    expect(mails("alice@example.com")).toEqual([]);
    // Signing in again lets her turn them back on; the same link still works afterwards.
    expect((await api("PATCH", "/v1/notification-preferences", alice, { email_sla: true })).statusCode).toBe(200);
  });

  it("skips notifications already read, issues ignored since, and members who left; a failed send is retried", async () => {
    const read = await create("Read in the app first", { assignee_membership_id: mem[bob] });
    const spam = await create("Marked as spam", { assignee_membership_id: mem[bob] });
    const start = Date.now();
    await runSlaChecks(t.database.db, new Date(start + 6 * M));
    const pending = (await t.owner.query("SELECT id FROM outbox WHERE id > $1 AND type IN ('sla.warning','sla.breached')", [lastOutbox])).rows.length;
    expect(pending).toBe(2);
    // Produce the notifications but hold the email jobs: read one in the app, ignore the other's issue.
    const from = lastOutbox;
    for (const r of (await t.owner.query("SELECT workspace_id, type, payload FROM outbox WHERE id > $1 AND type IN ('sla.warning','sla.breached') ORDER BY id", [from])).rows as { workspace_id: string; type: string; payload: Record<string, unknown> }[]) {
      await notifySlaEvent(t.database.db, { workspaceId: r.workspace_id, type: r.type, payload: r.payload });
    }
    const bobs = (await api("GET", "/v1/notifications?unread=true", bob)).json() as { data: { id: string; issue: { id: string } }[] };
    const readOne = bobs.data.find((n) => n.issue.id === read.id)!;
    expect((await api("POST", "/v1/notifications/read", bob, { ids: [readOne.id] })).json()).toEqual({ updated: 1 });
    await inWs((tx) => changeStatus(tx, ws, { type: "user", id: alice }, spam.id, { category: "ignored" }));
    lastOutbox = from;
    t.email.sent.length = 0;
    // deliver() replays the SLA events (no new rows) and then runs the held email jobs.
    await deliver();
    expect(mails("bob@example.com")).toEqual([]);

    // Deactivated since the notification: no email.
    const left = await create("Assignee leaves", { assignee_membership_id: mem[bob] });
    const s2 = Date.now();
    await runSlaChecks(t.database.db, new Date(s2 + 6 * M));
    const before = lastOutbox;
    for (const r of (await t.owner.query("SELECT workspace_id, type, payload FROM outbox WHERE id > $1 AND type = 'sla.warning' ORDER BY id", [before])).rows as { workspace_id: string; type: string; payload: Record<string, unknown> }[]) {
      await notifySlaEvent(t.database.db, { workspaceId: r.workspace_id, type: r.type, payload: r.payload });
    }
    const [ntf] = await withWorkspace(t.database.db, { workspaceId: ws, userId: bob }, (tx) => tx.select().from(schema.notifications).where(eq(schema.notifications.issueId, left.id)));
    await inWs((tx) => tx.update(schema.memberships).set({ status: "deactivated" }).where(eq(schema.memberships.id, mem[bob]!)));
    expect(await sendNotificationEmail(t.database.db, t.email, { workspaceId: ws, notificationId: ntf!.id, userId: bob, appOrigin: APP })).toBe("inactive");
    await inWs((tx) => tx.update(schema.memberships).set({ status: "active" }).where(eq(schema.memberships.id, mem[bob]!)));

    // The transport fails → the claim rolls back; the retry sends it once.
    let fail = true;
    const flaky = { send: async (m: EmailMessage) => { if (fail) throw new Error("smtp down"); t.email.sent.push(m); } };
    const job = { workspaceId: ws, notificationId: ntf!.id, userId: bob, appOrigin: APP };
    await expect(sendNotificationEmail(t.database.db, flaky, job)).rejects.toThrow("smtp down");
    fail = false;
    expect(await sendNotificationEmail(t.database.db, flaky, job)).toBe("sent");
    expect(await sendNotificationEmail(t.database.db, flaky, job)).toBe("already");
    expect(mails("bob@example.com").length).toBe(1);
    // A job naming someone else's notification reaches nothing (the worker works as the named recipient).
    expect(await sendNotificationEmail(t.database.db, t.email, { ...job, userId: alice })).toBe("gone");
    lastOutbox = Number((await t.owner.query<{ m: string }>("SELECT coalesce(max(id), 0) AS m FROM outbox")).rows[0]!.m);
  });

  it("RLS: preferences are personal; the unsubscribe token cannot be changed", async () => {
    const asAlice = await withWorkspace(t.database.db, { workspaceId: ws, userId: alice }, (tx) => tx.select().from(schema.notificationPreferences));
    expect(asAlice.map((p) => p.userId)).toEqual([alice]);
    expect(await inWs((tx) => tx.select().from(schema.notificationPreferences))).toEqual([]); // no user → nothing
    // Writing someone else's preference is refused, in this workspace or another.
    await expect(withWorkspace(t.database.db, { workspaceId: ws, userId: alice }, (tx) =>
      tx.insert(schema.notificationPreferences).values({ workspaceId: ws, userId: vera, unsubscribeToken: "b".repeat(32) }))).rejects.toThrow();
    await expect(withWorkspace(t.database.db, { workspaceId: ws, userId: alice }, (tx) =>
      tx.insert(schema.notificationPreferences).values({ workspaceId: otherWs, userId: alice, unsubscribeToken: "c".repeat(32) }))).rejects.toThrow();
    const upd = await withWorkspace(t.database.db, { workspaceId: ws, userId: alice }, (tx) =>
      tx.update(schema.notificationPreferences).set({ emailSla: false }).where(eq(schema.notificationPreferences.userId, bob)));
    expect(upd.rowCount).toBe(0);
    await expect(withWorkspace(t.database.db, { workspaceId: ws, userId: alice }, (tx) =>
      tx.update(schema.notificationPreferences).set({ unsubscribeToken: "d".repeat(32) }))).rejects.toThrow();
    await expect(withWorkspace(t.database.db, { workspaceId: ws, userId: alice }, (tx) => tx.delete(schema.notificationPreferences))).rejects.toThrow();
  });
});
