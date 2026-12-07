import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId } from "@tickzy/shared";
import { inArray } from "drizzle-orm";
import { schema, withWorkspace } from "@tickzy/db";
import { auth, setupTestApp } from "../../test-helpers.ts";
import { runSlaChecks } from "../sla/checker.ts";
import { changeStatus } from "../issues/domain.ts";
import { registerConsumers, NOTIFY_QUEUE } from "../../jobs/consumers.ts";
import { notifySlaEvent } from "./service.ts";

// T-402b-2 (ADR-047): SLA warnings/breaches → personal in-app notifications, from the real checker's outbox events.
let t: Awaited<ReturnType<typeof setupTestApp>>;
let alice: string; let bob: string; let carol: string; let vera: string; let eve: string; let carl: string;
let ws: string; let otherWs: string; let teamId: string;
const mem: Record<string, string> = {};
const M = 60_000;
type Ntf = { id: string; type: string; issue: { id: string; key: string; title: string }; data: { metric: string | null; due_at: string | null }; read_at: string | null };
type List = { data: Ntf[]; unread_count: number; next_cursor: string | null };
const api = (method: "GET" | "POST" | "PATCH", url: string, u: string, payload?: unknown, w = ws) =>
  t.app.inject({ method, url, headers: auth(u, w), ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
const list = async (u: string, q = "", w = ws) => {
  const res = await api("GET", `/v1/notifications${q}`, u, undefined, w);
  expect(res.statusCode).toBe(200);
  return res.json() as List;
};
const inWs = <T>(fn: (tx: Parameters<Parameters<typeof withWorkspace>[2]>[0]) => Promise<T>, w = ws) => withWorkspace(t.database.db, { workspaceId: w }, fn);
/** Feeds every SLA announcement the checker wrote (not yet consumed by this test) to the notify consumer. */
let lastOutbox = 0;
const countAnnounced = async () => Number((await t.owner.query<{ c: string }>("SELECT count(*) AS c FROM outbox WHERE type = 'notification.created'")).rows[0]!.c);
async function deliverSlaEvents(w = ws): Promise<number> {
  const rows = (await t.owner.query("SELECT id, workspace_id, type, payload FROM outbox WHERE id > $1 AND type IN ('sla.warning','sla.breached') ORDER BY id", [lastOutbox])).rows as { id: string; workspace_id: string; type: string; payload: Record<string, unknown> }[];
  let created = 0;
  for (const r of rows) {
    lastOutbox = Math.max(lastOutbox, Number(r.id));
    if (r.workspace_id === w || w === "*") created += await notifySlaEvent(t.database.db, { workspaceId: r.workspace_id, type: r.type, payload: r.payload });
  }
  return created;
}
const create = async (title: string, extra: Record<string, unknown> = {}, w = ws) => {
  const res = await api("POST", "/v1/issues", alice, { title, priority: "urgent", ...extra }, w);
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; key: string };
};

beforeAll(async () => {
  t = await setupTestApp();
  [alice, bob, carol, vera, eve, carl] = await Promise.all(["alice", "bob", "carol", "vera", "eve", "carl"].map((n) => t.createUser(`${n}@example.com`))) as [string, string, string, string, string, string];
  const mk = async (slug: string, prefix: string, u = alice) => (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(u), payload: { name: slug, slug, issue_prefix: prefix } })).json().id as string;
  ws = await mk("acme", "ACME");
  otherWs = await mk("other", "OTH", carl);
  teamId = newId("team");
  await inWs(async (tx) => {
    await tx.insert(schema.memberships).values([
      { id: newId("membership"), workspaceId: ws, userId: bob, role: "agent" },
      { id: newId("membership"), workspaceId: ws, userId: carol, role: "agent" },
      { id: newId("membership"), workspaceId: ws, userId: vera, role: "viewer" },
      { id: newId("membership"), workspaceId: ws, userId: eve, role: "agent", status: "deactivated" },
    ]);
    for (const m of await tx.select().from(schema.memberships)) mem[m.userId] = m.id;
    await tx.insert(schema.teams).values({ id: teamId, workspaceId: ws, name: "Tier 1" });
    await tx.insert(schema.teamMembers).values([{ workspaceId: ws, teamId, membershipId: mem[carol]! }, { workspaceId: ws, teamId, membershipId: mem[eve]! }]);
  });
  for (const [w, u] of [[ws, alice], [otherWs, carl]] as const) {
    expect((await api("POST", "/v1/sla/policies", u, { name: "Urgent", conditions: { priority: ["urgent"] }, targets: { first_response: { minutes: 10 } }, warn_percent: 50 }, w)).statusCode).toBe(201);
  }
  lastOutbox = Number((await t.owner.query<{ m: string }>("SELECT coalesce(max(id), 0) AS m FROM outbox")).rows[0]!.m);
});
afterAll(async () => { await t.teardown(); });

describe("SLA notifications (FR-5.4)", () => {
  it("the notify queue consumes SLA warnings and breaches", () => {
    const { subscriptions } = registerConsumers({ database: t.database, queue: {} as never, channels: {} as never, log: () => undefined });
    expect(subscriptions.queuesFor("sla.warning")).toContain(NOTIFY_QUEUE);
    expect(subscriptions.queuesFor("sla.breached")).toContain(NOTIFY_QUEUE);
    expect(subscriptions.queuesFor("issue.updated")).not.toContain(NOTIFY_QUEUE);
  });

  it("notifies the assignee; else the issue's team; else every active admin and agent — once per timer and type", async () => {
    const start = Date.now();
    const unowned = await create("Nobody owns this");
    const assigned = await create("Bob's issue", { assignee_membership_id: mem[bob] });
    const team = await create("Tier 1's issue", { team_id: teamId });
    const ignored = await create("Spam");
    const foreign = await create("Other workspace", {}, otherWs).catch(() => null); // alice is not a member there
    expect(foreign).toBeNull();

    // Warning at 5 min, breach at 10 min.
    expect(await runSlaChecks(t.database.db, new Date(start + 6 * M))).toMatchObject({ warned: 4 });
    // Marked as spam between the warning and its delivery: ignored issues never notify (FR-3.1).
    await inWs((tx) => changeStatus(tx, ws, { type: "user", id: alice }, ignored.id, { category: "ignored" }));
    // unowned → alice, bob, carol (admin + agents; not the viewer, not the deactivated agent); assigned → bob; team → carol.
    expect(await deliverSlaEvents()).toBe(3 + 1 + 1);
    expect(await runSlaChecks(t.database.db, new Date(start + 11 * M))).toMatchObject({ breached: 3 });
    expect(await deliverSlaEvents()).toBe(5);

    const of = async (u: string) => (await list(u)).data.map((n) => `${n.type} ${n.issue.title}`).sort();
    expect(await of(alice)).toEqual(["sla.breached Nobody owns this", "sla.warning Nobody owns this"]);
    expect(await of(bob)).toEqual(["sla.breached Bob's issue", "sla.breached Nobody owns this", "sla.warning Bob's issue", "sla.warning Nobody owns this"]);
    expect(await of(carol)).toEqual(["sla.breached Nobody owns this", "sla.breached Tier 1's issue", "sla.warning Nobody owns this", "sla.warning Tier 1's issue"]);
    expect(await of(vera)).toEqual([]);
    const first = (await list(bob)).data.find((n) => n.issue.id === assigned.id && n.type === "sla.breached")!;
    expect(first).toMatchObject({ issue: { key: expect.stringMatching(/^ACME-\d+$/) }, data: { metric: "first_response" }, read_at: null });
    expect(first.data.due_at).not.toBeNull();
    expect((await list(alice)).data.every((n) => n.issue.id === unowned.id)).toBe(true);
    expect((await list(carol)).data.some((n) => n.issue.id === team.id)).toBe(true);

    // Replays (the queue delivers at least once) create nothing and announce nothing.
    const outboxBefore = await countAnnounced();
    expect(outboxBefore).toBe(6); // one per announcement that notified someone
    lastOutbox = 0;
    expect(await deliverSlaEvents()).toBe(0);
    expect(await countAnnounced()).toBe(outboxBefore);
  });

  it("members read and mark only their own; counts, paging, validation, tokens and other workspaces", async () => {
    const bobs = await list(bob);
    expect(bobs.unread_count).toBe(4);
    // Paging: exactly once each.
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: List = await list(bob, `?limit=3${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...page.data.map((n) => n.id));
      cursor = page.next_cursor;
    } while (cursor);
    expect(seen).toEqual(bobs.data.map((n) => n.id));
    expect(new Set(seen).size).toBe(4);

    // Alice cannot mark Bob's notification read (RLS: out of reach), Bob can.
    const target = bobs.data[0]!;
    expect((await api("POST", "/v1/notifications/read", alice, { ids: [target.id] })).json()).toEqual({ updated: 0 });
    expect((await list(bob)).unread_count).toBe(4);
    expect((await api("POST", "/v1/notifications/read", bob, { ids: [target.id] })).json()).toEqual({ updated: 1 });
    expect((await api("POST", "/v1/notifications/read", bob, { ids: [target.id] })).json()).toEqual({ updated: 0 });
    const after = await list(bob);
    expect(after.unread_count).toBe(3);
    expect(after.data.find((n) => n.id === target.id)!.read_at).not.toBeNull();
    expect((await list(bob, "?unread=true")).data.map((n) => n.id)).not.toContain(target.id);
    expect((await api("POST", "/v1/notifications/read", bob, { all: true })).json()).toEqual({ updated: 3 });
    expect((await list(bob)).unread_count).toBe(0);
    expect((await list(alice)).unread_count).toBe(2); // untouched

    // Validation.
    for (const body of [{}, { ids: [] }, { ids: ["vw_01JD0000000000000000000000"] }, { all: false }, { ids: [target.id], all: true }]) {
      expect((await api("POST", "/v1/notifications/read", bob, body)).statusCode).toBe(422);
    }
    expect((await api("GET", "/v1/notifications?limit=0", bob)).statusCode).toBe(422);
    expect((await api("GET", "/v1/notifications?cursor=nope", bob)).statusCode).toBe(422);
    expect((await api("GET", "/v1/notifications?foo=1", bob)).statusCode).toBe(422);

    // API tokens: notifications belong to people.
    const tok = (await api("POST", "/v1/api-tokens", alice, { name: "ci", scopes: ["issues:read"], expires_in_days: 30 })).json().token as string;
    expect((await t.app.inject({ url: "/v1/notifications", headers: { authorization: `Bearer ${tok}` } })).statusCode).toBe(403);
    // Other workspace: its member sees nothing of ours; a non-member gets 404.
    expect((await list(carl, "", otherWs)).data).toEqual([]);
    expect((await api("GET", "/v1/notifications", carl)).statusCode).toBe(404);
  });

  it("RLS: rows are personal even inside the tenant, and only read_at can change", async () => {
    const noUser = await inWs((tx) => tx.select().from(schema.notifications));
    expect(noUser).toEqual([]);
    const asBob = await withWorkspace(t.database.db, { workspaceId: ws, userId: bob }, (tx) => tx.select().from(schema.notifications));
    expect(asBob.length).toBe(4);
    expect(asBob.every((n) => n.userId === bob)).toBe(true);
    await expect(withWorkspace(t.database.db, { workspaceId: ws, userId: bob }, (tx) => tx.update(schema.notifications).set({ userId: alice }))).rejects.toThrow();
    await expect(withWorkspace(t.database.db, { workspaceId: ws, userId: bob }, (tx) => tx.delete(schema.notifications))).rejects.toThrow();
    // Inserting into another tenant is refused.
    await expect(inWs((tx) => tx.insert(schema.notifications).values({ id: newId("notification"), workspaceId: otherWs, userId: carl, type: "sla.warning", issueId: asBob[0]!.issueId, dedupeKey: "x" }))).rejects.toThrow();
  });

  it("a deactivated assignee is skipped: the issue's team, else admins and agents, hear about it", async () => {
    const start = Date.now();
    const noTeam = await create("Assigned to someone who left");
    const withTeam = await create("Assigned to someone who left, team set", { team_id: teamId });
    await inWs((tx) => tx.update(schema.issues).set({ assigneeMembershipId: mem[eve]! }).where(inArray(schema.issues.id, [noTeam.id, withTeam.id])));
    await runSlaChecks(t.database.db, new Date(start + 6 * M));
    expect(await deliverSlaEvents()).toBe(3 + 1); // alice, bob, carol; carol (team)
    const asEve = await withWorkspace(t.database.db, { workspaceId: ws, userId: eve }, (tx) => tx.select().from(schema.notifications));
    expect(asEve).toEqual([]);
    for (const u of [alice, bob]) expect((await list(u)).data.filter((n) => n.issue.id === withTeam.id)).toEqual([]);
    expect((await list(carol)).data.filter((n) => n.issue.id === withTeam.id || n.issue.id === noTeam.id).length).toBe(2);
    await api("POST", "/v1/notifications/read", alice, { all: true });
  });

  it("an issue ignored after the announcement drops out of the list and the count", async () => {
    const start = Date.now();
    const issue = await create("Later ignored", { assignee_membership_id: mem[alice] });
    await runSlaChecks(t.database.db, new Date(start + 6 * M));
    expect(await deliverSlaEvents()).toBe(1);
    expect((await list(alice)).unread_count).toBe(1);
    await inWs((tx) => changeStatus(tx, ws, { type: "user", id: alice }, issue.id, { category: "ignored" }));
    const l = await list(alice);
    expect(l.unread_count).toBe(0);
    expect(l.data.some((n) => n.issue.id === issue.id)).toBe(false);
  });
});
