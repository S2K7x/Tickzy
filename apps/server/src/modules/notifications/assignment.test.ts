import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId } from "@tickzy/shared";
import { eq } from "drizzle-orm";
import { schema, withWorkspace } from "@tickzy/db";
import { auth, setupTestApp, testConfig } from "../../test-helpers.ts";
import { changeStatus } from "../issues/domain.ts";
import { registerConsumers, NOTIFY_EMAIL_QUEUE, NOTIFY_QUEUE, type OutboxJob } from "../../jobs/consumers.ts";
import { notifyAssignment } from "./service.ts";
import { describeNotification } from "./deliverable.ts";

// T-404c (FR-3.4, ADR-051): every assignment (manual, create, bulk, API, round-robin) announces `issue.assigned`; the
// notify consumer gives the new assignee an "assigned to you" notification, which the email consumer also sends.
let t: Awaited<ReturnType<typeof setupTestApp>>;
let alice: string; let bob: string; let carol: string; let vera: string; let carl: string;
let ws: string; let otherWs: string;
const mem: Record<string, string> = {};
const APP = new URL(testConfig.APP_ORIGIN).origin;
type Ntf = { id: string; type: string; issue: { id: string; key: string; title: string }; data: { by: string | null; automation: string | null }; read_at: string | null };
const api = (method: "GET" | "POST" | "PATCH", url: string, u: string, payload?: unknown, w = ws) =>
  t.app.inject({ method, url, headers: auth(u, w), ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
const inWs = <T>(fn: (tx: Parameters<Parameters<typeof withWorkspace>[2]>[0]) => Promise<T>, w = ws) => withWorkspace(t.database.db, { workspaceId: w }, fn);
const assigned = async (u: string, w = ws) => {
  const res = await api("GET", "/v1/notifications", u, undefined, w);
  expect(res.statusCode).toBe(200);
  return (res.json().data as Ntf[]).filter((n) => n.type === "issue.assigned");
};
const create = async (title: string, extra: Record<string, unknown> = {}, u = alice) => {
  const res = await api("POST", "/v1/issues", u, { title, ...extra });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; key: string };
};
const patch = async (ref: string, payload: Record<string, unknown>, u = alice) => {
  const res = await api("PATCH", `/v1/issues/${ref}`, u, payload);
  expect(res.statusCode).toBe(200);
};

/** The real consumers, run against captured jobs (as pg-boss would call them). */
const handlers: Record<string, (job: { data: OutboxJob; retryCount: number }) => Promise<void>> = {};
let lastOutbox = 0;
const outboxSince = async (types: string[], since = lastOutbox) => (await t.owner.query("SELECT id, workspace_id, type, payload FROM outbox WHERE id > $1 AND type = ANY($2) ORDER BY id", [since, types])).rows as { id: string; workspace_id: string; type: string; payload: Record<string, unknown> }[];
const job = (r: { id: string; workspace_id: string; type: string; payload: Record<string, unknown> }) => ({ data: { event_id: Number(r.id), workspace_id: r.workspace_id, type: r.type, payload: r.payload, created_at: "" }, retryCount: 0 });
const maxOutbox = async () => Number((await t.owner.query<{ m: string }>("SELECT coalesce(max(id), 0) AS m FROM outbox")).rows[0]!.m);
/** Feeds every new `issue.assigned` to the notify queue, then every resulting `notification.created` to the email queue. Returns how many notifications were created. */
async function deliver(): Promise<number> {
  const since = lastOutbox;
  for (const r of await outboxSince(["issue.assigned"], since)) await handlers[NOTIFY_QUEUE]!(job(r));
  const created = await outboxSince(["notification.created"], since);
  for (const r of created) await handlers[NOTIFY_EMAIL_QUEUE]!(job(r));
  lastOutbox = await maxOutbox();
  return created.length;
}
const mails = (to: string) => t.email.sent.filter((m) => m.to === to);

beforeAll(async () => {
  t = await setupTestApp();
  [alice, bob, carol, vera, carl] = await Promise.all(["alice", "bob", "carol", "vera", "carl"].map((n) => t.createUser(`${n}@example.com`))) as [string, string, string, string, string];
  await t.owner.query("UPDATE users SET name = 'Alice Admin' WHERE id = $1", [alice]);
  const mk = async (slug: string, prefix: string, u = alice) => (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(u), payload: { name: slug, slug, issue_prefix: prefix } })).json().id as string;
  ws = await mk("acme", "ACME");
  otherWs = await mk("other", "OTH", carl);
  await inWs(async (tx) => {
    await tx.insert(schema.memberships).values([
      { id: newId("membership"), workspaceId: ws, userId: bob, role: "agent" },
      { id: newId("membership"), workspaceId: ws, userId: carol, role: "agent" },
      { id: newId("membership"), workspaceId: ws, userId: vera, role: "viewer" },
    ]);
    for (const m of await tx.select().from(schema.memberships)) mem[m.userId] = m.id;
  });
  const queue = { work: async (name: string, fn: never) => { handlers[name] = fn; }, send: async () => null };
  const { subscriptions, start } = registerConsumers({ database: t.database, queue: queue as never, channels: {} as never, notifyEmail: { email: t.email, appOrigin: APP }, log: () => undefined });
  await start();
  expect(subscriptions.queuesFor("issue.assigned")).toEqual([NOTIFY_QUEUE]);
  lastOutbox = await maxOutbox();
});
afterAll(async () => { await t.teardown(); });

describe("assigned-to-you notifications (FR-3.4)", () => {
  it("a manual assignment notifies the new assignee in the app and by email, once even on replay; self-assignment does not", async () => {
    const issue = await create("Webhooks failing");
    await patch(issue.key, { assignee_membership_id: mem[bob] });
    expect(await deliver()).toBe(1);
    const [n] = await assigned(bob);
    expect(n).toMatchObject({ issue: { id: issue.id, key: issue.key, title: "Webhooks failing" }, data: { by: "Alice Admin", automation: null }, read_at: null });
    expect(await assigned(alice)).toEqual([]);
    expect(await assigned(carol)).toEqual([]);
    const [mail] = mails("bob@example.com");
    expect(mail!.subject).toBe(`[${issue.key}] Assigned to you`);
    expect(mail!.text).toContain("Alice Admin assigned this issue to you.");
    expect(mail!.text).toContain(`${APP}/inbox?issue=${issue.id}`);
    expect(mail!.text).toContain("Stop notification emails from acme");

    // Replay of the assignment and of the notification: nothing new.
    for (const r of await outboxSince(["issue.assigned"], 0)) expect(await notifyAssignment(t.database.db, { workspaceId: r.workspace_id, type: r.type, payload: r.payload })).toBe(0);
    for (const r of await outboxSince(["notification.created"], 0)) await handlers[NOTIFY_EMAIL_QUEUE]!(job(r));
    expect(await assigned(bob)).toHaveLength(1);
    expect(mails("bob@example.com")).toHaveLength(1);

    // Taking it yourself: you know. Assigning it back to Bob later is a new assignment.
    await patch(issue.key, { assignee_membership_id: mem[carol] }, carol);
    expect(await deliver()).toBe(0);
    await patch(issue.key, { assignee_membership_id: mem[bob] }, carol);
    expect(await deliver()).toBe(1);
    expect((await assigned(bob)).map((x) => x.data.by)).toEqual(["carol@example.com", "Alice Admin"]); // no name → email
  });

  it("creation with an assignee, bulk changes and API tokens notify too; unassigning does not announce anything", async () => {
    const created = await create("Created for Bob", { assignee_membership_id: mem[bob] });
    const a = await create("Bulk one");
    const b = await create("Bulk two");
    const bulk = await api("POST", "/v1/issues/bulk", alice, { issues: [a.key, b.key], changes: { assignee_membership_id: mem[carol] } });
    expect(bulk.statusCode).toBe(200);
    const tok = (await api("POST", "/v1/api-tokens", alice, { name: "ci", scopes: ["issues:write"], expires_in_days: 30 })).json().token as string;
    const viaApi = await t.app.inject({ method: "POST", url: "/v1/issues", headers: { authorization: `Bearer ${tok}` }, payload: { title: "From the API", assignee_membership_id: mem[bob] } });
    expect(viaApi.statusCode).toBe(201);
    expect(await deliver()).toBe(4);
    const bobs = await assigned(bob);
    expect(bobs.find((n) => n.issue.id === created.id)!.data).toMatchObject({ by: "Alice Admin", automation: null });
    expect(bobs.find((n) => n.issue.id === viaApi.json().id)!.data).toEqual({ metric: null, due_at: null, by: null, automation: null });
    expect((await assigned(carol)).filter((n) => [a.id, b.id].includes(n.issue.id))).toHaveLength(2);
    expect(mails("bob@example.com").some((m) => m.text.includes("This issue was assigned to you."))).toBe(true);

    await patch(created.key, { assignee_membership_id: null });
    expect(await outboxSince(["issue.assigned"])).toEqual([]);
    expect(await deliver()).toBe(0);
  });

  it("round-robin assignments say so", async () => {
    const team = await api("POST", "/v1/teams", alice, { name: "Tier 1", assignment_strategy: "round_robin", member_ids: [mem[carol]] });
    expect(team.statusCode).toBe(201);
    const issue = await create("Routed to Tier 1", { team_id: team.json().id });
    expect(await deliver()).toBe(1);
    const n = (await assigned(carol)).find((x) => x.issue.id === issue.id)!;
    expect(n.data).toMatchObject({ by: null, automation: "round_robin" });
    expect(mails("carol@example.com").at(-1)!.text).toContain("The team's round-robin assigned this issue to you.");
  });

  it("nothing for a stale assignment, an assignee who left, an ignored issue, an opt-out by email, or a forged payload", async () => {
    // Reassigned before the job ran: only the current assignee hears about it.
    const stale = await create("Passed along");
    await patch(stale.key, { assignee_membership_id: mem[bob] });
    await patch(stale.key, { assignee_membership_id: mem[carol] });
    expect(await deliver()).toBe(1);
    expect((await assigned(bob)).some((n) => n.issue.id === stale.id)).toBe(false);
    expect((await assigned(carol)).some((n) => n.issue.id === stale.id)).toBe(true);

    // Bob deactivated before delivery.
    const left = await create("Bob left");
    await patch(left.key, { assignee_membership_id: mem[bob] });
    await inWs((tx) => tx.update(schema.memberships).set({ status: "deactivated" }).where(eq(schema.memberships.id, mem[bob]!)));
    expect(await deliver()).toBe(0);
    await inWs((tx) => tx.update(schema.memberships).set({ status: "active" }).where(eq(schema.memberships.id, mem[bob]!)));

    // Marked as spam before delivery.
    const spam = await create("Spam");
    await patch(spam.key, { assignee_membership_id: mem[bob] });
    await inWs((tx) => changeStatus(tx, ws, { type: "user", id: alice }, spam.id, { category: "ignored" }));
    expect(await deliver()).toBe(0);

    // Email off: in the app only (the same switch as SLA emails, ADR-051).
    expect((await api("PATCH", "/v1/notification-preferences", bob, { email_sla: false })).statusCode).toBe(200);
    const quiet = await create("Quiet");
    const before = mails("bob@example.com").length;
    await patch(quiet.key, { assignee_membership_id: mem[bob] });
    expect(await deliver()).toBe(1);
    expect((await assigned(bob)).some((n) => n.issue.id === quiet.id)).toBe(true);
    expect(mails("bob@example.com")).toHaveLength(before);

    // Forged or malformed payloads: another workspace's issue, a member of another workspace, bad ids, unknown automation.
    const theirs = (await api("POST", "/v1/issues", carl, { title: "Theirs" }, otherWs)).json() as { id: string };
    const ev = (w: string, payload: Record<string, unknown>) => notifyAssignment(t.database.db, { workspaceId: w, type: "issue.assigned", payload: { event_id: 999_999, actor_type: "user", actor_id: alice, automation: null, ...payload } });
    expect(await ev(ws, { issue_id: theirs.id, to: mem[bob] })).toBe(0);
    expect(await ev(otherWs, { issue_id: quiet.id, to: mem[bob] })).toBe(0);
    expect(await ev(ws, { issue_id: quiet.id, to: mem[carl] })).toBe(0);
    expect(await ev(ws, { issue_id: quiet.id, to: "nope" })).toBe(0);
    expect(await ev(ws, { issue_id: quiet.id, to: mem[bob], event_id: "1; drop" })).toBe(0);
    expect(await ev(ws, { issue_id: quiet.id, to: mem[bob], event_id: 999_998, actor_type: "system", actor_id: null, automation: "<script>" })).toBe(1);
    const forgedAutomation = (await assigned(bob)).find((n) => n.issue.id === quiet.id && n.data.by === null)!;
    expect(forgedAutomation.data.automation).toBeNull();
    expect(await assigned(carl, otherWs)).toEqual([]);
  });

  it("RLS: assignment rows are personal like the SLA ones", async () => {
    const asCarol = await withWorkspace(t.database.db, { workspaceId: ws, userId: carol }, (tx) => tx.select().from(schema.notifications));
    expect(asCarol.length).toBeGreaterThan(0);
    expect(asCarol.every((n) => n.userId === carol)).toBe(true);
    expect(await inWs((tx) => tx.select().from(schema.notifications))).toEqual([]);
  });

  it("describes assignments for email and Slack", () => {
    expect(describeNotification({ type: "issue.assigned", data: { by: "Dana", automation: null } })).toEqual({ breached: false, headline: "Assigned to you", detail: "Dana assigned this issue to you." });
    expect(describeNotification({ type: "issue.assigned", data: { by: null, automation: "round_robin" } }).detail).toBe("The team's round-robin assigned this issue to you.");
    expect(describeNotification({ type: "issue.assigned", data: {} }).detail).toBe("This issue was assigned to you.");
    expect(describeNotification({ type: "sla.breached", data: { metric: "first_response" } }).headline).toBe("SLA breached · first response");
  });
});
