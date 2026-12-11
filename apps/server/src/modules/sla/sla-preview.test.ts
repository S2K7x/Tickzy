import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { count, eq } from "drizzle-orm";
import { newId, type StatusCategory } from "@tickzy/shared";
import { WEEKDAYS } from "@tickzy/shared/sla";
import { schema, withWorkspace, type ChannelKind } from "@tickzy/db";
import { auth, setupTestApp } from "../../test-helpers.ts";
import { createIssue, defaultStatusId } from "../issues/domain.ts";
import { outcomeOf } from "./preview.ts";

// T-403b: POST /v1/sla/policies/preview — which policy would apply to recent issues, and what a draft's targets would
// have done on each issue's real timeline (replayed with the shared engine). Read-only, admin only, tenant-isolated.
let t: Awaited<ReturnType<typeof setupTestApp>>;
let alice: string;
let bob: string;
let ws: string;
let otherWs: string;
const M = 60_000;
const NOW = Date.now();
const BASE = NOW - 3 * 24 * 60 * M; // the issues were opened three days ago
const inWs = <T>(fn: (tx: Parameters<Parameters<typeof withWorkspace>[2]>[0]) => Promise<T>, w = ws) => withWorkspace(t.database.db, { workspaceId: w }, fn);
const api = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown, u = alice, w = ws) =>
  t.app.inject({ method, url, headers: auth(u, w), ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
const preview = (body: Record<string, unknown>, u = alice, w = ws) => api("POST", "/v1/sla/policies/preview", body, u, w);

/** An issue whose timeline we write with exact times: creation, public messages and status changes. */
async function issueWithTimeline(w: string, o: {
  title: string; channel: ChannelKind; priority?: "urgent" | "high" | "normal" | "low"; accountId?: string; at?: number;
  steps?: ({ customer: number } | { team: number; to?: StatusCategory } | { status: StatusCategory; at: number } | { automated: number } | { note: number })[];
}): Promise<string> {
  const at = o.at ?? BASE;
  const conversation = newId("conversation");
  const id = await inWs(async (tx) => {
    await tx.insert(schema.conversations).values({ id: conversation, workspaceId: w, channelKind: o.channel });
    const issue = await createIssue(tx, w, { type: "system", id: null }, { title: o.title, channelKind: o.channel, priority: o.priority, accountId: o.accountId });
    let status: StatusCategory = "triage";
    const msg = (direction: "in" | "out", when: number, extra: Partial<typeof schema.messages.$inferInsert> = {}) => {
      const mid = newId("message");
      return tx.insert(schema.messages).values({
        id: mid, workspaceId: w, conversationId: conversation, issueId: issue.id, direction, visibility: "public", authorType: direction === "in" ? "contact" : "member",
        bodyText: "x", source: o.channel, createdAt: new Date(when), ...(direction === "in" ? { deliveryState: "received" as const } : {}), ...extra,
      }).then(() => mid);
    };
    const statusEvent = (to: StatusCategory, when: number, messageId?: string) => {
      const from = status;
      status = to;
      return tx.insert(schema.issueEvents).values({ workspaceId: w, issueId: issue.id, type: "issue.status_changed", actorType: "system", data: { from: { category: from }, to: { category: to }, ...(messageId ? { message_id: messageId } : {}) }, createdAt: new Date(messageId ? NOW : when) });
    };
    for (const s of o.steps ?? []) {
      if ("customer" in s) await msg("in", s.customer);
      else if ("automated" in s) await msg("in", s.automated, { meta: { automated: true } });
      else if ("note" in s) await msg("out", s.note, { visibility: "internal" });
      else if ("team" in s) {
        const mid = await msg("out", s.team);
        if (s.to) await statusEvent(s.to, s.team, mid); // caused by the message: happens at the message's time
      } else await statusEvent(s.status, s.at);
    }
    // The issue row ends in the timeline's last status (as the domain would have left it).
    await tx.update(schema.issues).set({ statusCategory: status, statusId: await defaultStatusId(tx, status) }).where(eq(schema.issues.id, issue.id));
    return issue.id;
  }, w);
  // Backdate the creation (the app role may not rewrite timeline rows).
  await t.owner.query("UPDATE issues SET created_at = $1 WHERE id = $2", [new Date(at), id]);
  await t.owner.query("UPDATE issue_events SET created_at = $1 WHERE issue_id = $2 AND type = 'issue.created'", [new Date(at), id]);
  return id;
}

const allDay = Object.fromEntries(WEEKDAYS.map((d) => [d, [{ start: "00:00", end: "24:00" }]]));
const draft = (over: Record<string, unknown> = {}) => ({
  name: "Email", conditions: { channel: ["email"] }, pause_resolution_in: ["waiting_on_customer"],
  targets: { first_response: { minutes: 120 }, resolution: { minutes: 600 } }, ...over,
});
type Row = { id: string; key: string; match: { kind: string; name?: string }; outcomes: { metric: string; outcome: string; due_at: string | null; missed: number; timers: number }[]; account: { name: string; tier: string | null } | null };
const byId = (res: { json: () => { data: Row[] } }) => new Map(res.json().data.map((r) => [r.id, r]));

let urgent: string;
let dflt: string;
let off: string;
let met: string; // email: replied in 60 min, resolved in 5 h
let late: string; // email: replied after 180 min, waiting on customer since (resolution paused)
let urgentIssue: string; // email but urgent → the Urgent policy
let slackIssue: string; // slack → Default
let enterprise: string; // email on an enterprise account, never answered
let reopened: string; // email: next response tracking
let account: string;

beforeAll(async () => {
  t = await setupTestApp();
  alice = await t.createUser("alice@example.com");
  bob = await t.createUser("bob@example.com");
  const mk = async (slug: string, prefix: string) => (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: slug, slug, issue_prefix: prefix } })).json().id as string;
  ws = await mk("acme", "ACME");
  otherWs = await mk("other", "OTH");
  await inWs((tx) => tx.insert(schema.memberships).values({ id: newId("membership"), workspaceId: ws, userId: bob, role: "agent" }));
  account = newId("account");
  await inWs((tx) => tx.insert(schema.accounts).values({ id: account, workspaceId: ws, name: "Globex", tier: "enterprise" }));

  met = await issueWithTimeline(ws, { title: "Met", channel: "email", steps: [{ team: BASE + 60 * M, to: "waiting_on_customer" }, { status: "resolved", at: BASE + 300 * M }] });
  late = await issueWithTimeline(ws, { title: "Late", channel: "email", steps: [{ note: BASE + 10 * M }, { team: BASE + 180 * M, to: "waiting_on_customer" }, { automated: BASE + 200 * M }] });
  urgentIssue = await issueWithTimeline(ws, { title: "Urgent one", channel: "email", priority: "urgent" });
  slackIssue = await issueWithTimeline(ws, { title: "From Slack", channel: "slack" });
  enterprise = await issueWithTimeline(ws, { title: "Enterprise", channel: "email", accountId: account, at: NOW - 30 * M });
  reopened = await issueWithTimeline(ws, {
    title: "Back and forth", channel: "email", at: BASE + 10,
    steps: [{ team: BASE + 30 * M, to: "waiting_on_customer" }, { customer: BASE + 40 * M }, { status: "waiting_on_us", at: BASE + 40 * M }, { team: BASE + 50 * M }, { status: "resolved", at: BASE + 60 * M }],
  });
  await issueWithTimeline(otherWs, { title: "Other tenant", channel: "email" });
  // Older data without the creation category: the first status change tells where the issue started.
  await t.owner.query("DELETE FROM issue_events WHERE issue_id = $1 AND type = 'issue.created'", [reopened]);

  const mkPolicy = async (body: Record<string, unknown>) => {
    const res = await api("POST", "/v1/sla/policies", body);
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  };
  urgent = await mkPolicy({ name: "Urgent", conditions: { priority: ["urgent"] }, targets: { first_response: { minutes: 30 } } });
  dflt = await mkPolicy({ name: "Default", targets: { first_response: { minutes: 480 } } });
  off = await mkPolicy({ name: "Switched off", enabled: false, targets: { first_response: { minutes: 1 } } });
});
afterAll(async () => { await t.teardown(); });

describe("SLA policy preview on recent issues", () => {
  it("places the draft in the evaluation order: last by default, so the catch-all Default takes everything", async () => {
    const res = await preview({ policy: draft() });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.position).toBe(3);
    expect(body.summary).toMatchObject({ issues: 6, matched: 0, other_policy: 6, no_policy: 0 });
    const rows = byId(res);
    expect(rows.get(urgentIssue)!.match).toEqual({ kind: "policy", id: urgent, name: "Urgent" });
    expect(rows.get(met)!.match).toEqual({ kind: "policy", id: dflt, name: "Default" });
    // Newest first, with the issue key; the other workspace's issue is not there.
    expect(body.data[0].id).toBe(enterprise);
    expect(body.data[0].key).toMatch(/^ACME-\d+$/);
    expect(body.data.map((r: Row) => r.key)).not.toContain("OTH-1");
  });

  it("replays each taken issue's real timeline through the draft's targets", async () => {
    const res = await preview({ policy: draft(), position: 1 }); // after Urgent, before Default
    expect(res.statusCode).toBe(200);
    const { summary } = res.json();
    const rows = byId(res);
    expect(rows.get(urgentIssue)!.match.kind).toBe("policy"); // Urgent comes first
    expect(rows.get(slackIssue)!.match).toMatchObject({ kind: "policy", name: "Default" }); // not email
    expect(rows.get(met)!.match.kind).toBe("draft");
    expect(rows.get(met)!.outcomes).toEqual([
      { metric: "first_response", outcome: "met", due_at: null, finished_at: new Date(BASE + 60 * M).toISOString(), timers: 1, missed: 0 },
      { metric: "resolution", outcome: "met", due_at: null, finished_at: new Date(BASE + 300 * M).toISOString(), timers: 1, missed: 0 },
    ]);
    // Replied after 180 min against 120: missed at the deadline. Waiting on the customer since → resolution paused.
    // Internal notes and automated mail are not events.
    expect(rows.get(late)!.outcomes).toEqual([
      { metric: "first_response", outcome: "missed", due_at: new Date(BASE + 120 * M).toISOString(), finished_at: new Date(BASE + 120 * M).toISOString(), timers: 1, missed: 1 },
      { metric: "resolution", outcome: "paused", due_at: null, finished_at: null, timers: 1, missed: 0 },
    ]);
    // Opened 30 minutes ago, never answered: both still running.
    expect(rows.get(enterprise)!.outcomes.map((o) => o.outcome)).toEqual(["running", "running"]);
    expect(rows.get(enterprise)!.account).toEqual({ id: account, name: "Globex", tier: "enterprise" });
    expect(summary).toEqual({ issues: 6, matched: 4, other_policy: 2, no_policy: 0, met: 2, missed: 1, running: 1 });
  });

  it("tracks next response, schedules and the draft's own conditions (tier)", async () => {
    const res = await preview({ policy: draft({ conditions: { tier: ["enterprise"] }, targets: { next_response: { minutes: 15 }, first_response: { minutes: 60 } } }), position: 0 });
    const rows = byId(res);
    expect(rows.get(enterprise)!.match.kind).toBe("draft");
    expect(rows.get(met)!.match.kind).toBe("policy");
    const res2 = await preview({ policy: draft({ targets: { next_response: { minutes: 15 }, first_response: { minutes: 60 } } }), position: 0 });
    // Automated mail after the first reply does not start a next-response clock.
    expect(byId(res2).get(late)!.outcomes.map((o) => o.metric)).toEqual(["first_response"]);
    // Never answered: the deadline passed before now, so it counts as missed (not "running").
    expect(byId(res2).get(urgentIssue)!.outcomes).toEqual([
      { metric: "first_response", outcome: "missed", due_at: new Date(BASE + 60 * M).toISOString(), finished_at: new Date(BASE + 60 * M).toISOString(), timers: 1, missed: 1 },
    ]);
    // Customer wrote at +40, the team answered at +50: next response met within 15 minutes.
    expect(byId(res2).get(reopened)!.outcomes).toEqual([
      { metric: "first_response", outcome: "met", due_at: null, finished_at: new Date(BASE + 30 * M).toISOString(), timers: 1, missed: 0 },
      { metric: "next_response", outcome: "met", due_at: null, finished_at: new Date(BASE + 50 * M).toISOString(), timers: 1, missed: 0 },
    ]);
    // Targets with a schedule count in it (an always-open one gives the same deadline as none).
    const s = await api("POST", "/v1/business-schedules", { name: "Always", timezone: "UTC", weekly: allDay, overrides: [] });
    const res3 = await preview({ policy: draft({ targets: { first_response: { minutes: 120, schedule_ids: [s.json().id] } } }), position: 0 });
    expect(byId(res3).get(late)!.outcomes[0]).toMatchObject({ outcome: "missed", due_at: new Date(BASE + 120 * M).toISOString() });
  });

  it("editing a policy: the draft takes its place; disabled policies never match", async () => {
    // Default edited to email-only: the Slack issue now falls through (the disabled policy does not catch it).
    const res = await preview({ policy: draft({ name: "Default" }), replaces: dflt });
    expect(res.json().position).toBe(1);
    const rows = byId(res);
    expect(rows.get(slackIssue)!.match).toEqual({ kind: "none" });
    expect(rows.get(met)!.match.kind).toBe("draft");
    expect(res.json().summary).toMatchObject({ matched: 4, other_policy: 1, no_policy: 1 });
    // A position past the end is clamped.
    expect((await preview({ policy: draft(), replaces: off, position: 99 })).json().position).toBe(2);
    expect((await preview({ policy: draft(), replaces: newId("slaPolicy") })).statusCode).toBe(404);
  });

  it("validates like saving would, and is admin only and tenant-isolated", async () => {
    expect((await preview({ policy: draft() }, bob)).statusCode).toBe(403);
    expect((await preview({ policy: draft({ targets: {} }) })).statusCode).toBe(422);
    expect((await preview({ policy: draft(), extra: 1 })).statusCode).toBe(422);
    expect((await preview({ policy: draft({ targets: { first_response: { minutes: 60, schedule_ids: [newId("businessSchedule")] } } }) })).statusCode).toBe(422);
    // Another workspace's account or policy cannot be named.
    expect((await preview({ policy: draft({ conditions: { account_ids: [account] } }) }, alice, otherWs)).statusCode).toBe(422);
    expect((await preview({ policy: draft(), replaces: dflt }, alice, otherWs)).statusCode).toBe(404);
    const other = await preview({ policy: draft() }, alice, otherWs);
    expect(other.json().summary).toMatchObject({ issues: 1, matched: 1 });
  });

  it("writes nothing", async () => {
    const counts = () => inWs(async (tx) => [
      (await tx.select({ n: count() }).from(schema.slaTargets))[0]!.n,
      (await tx.select({ n: count() }).from(schema.auditLog))[0]!.n,
      (await tx.select({ n: count() }).from(schema.slaPolicies))[0]!.n,
    ]);
    const before = await counts();
    await preview({ policy: draft(), position: 0 });
    expect(await counts()).toEqual(before);
    const [issue] = await inWs((tx) => tx.select({ p: schema.issues.slaPolicyId }).from(schema.issues).where(eq(schema.issues.id, met)));
    expect(issue!.p).toBeNull(); // created before any policy existed; the preview does not attach one
  });

  it("looks at the latest 50 issues only", async () => {
    await inWs(async (tx) => {
      for (let i = 0; i < 50; i++) await createIssue(tx, otherWs, { type: "system", id: null }, { title: `n${i}`, channelKind: "api" });
    }, otherWs);
    const res = await preview({ policy: draft({ conditions: {} }) }, alice, otherWs);
    expect(res.json().summary.issues).toBe(50);
    expect(res.json().data.map((r: Row) => r.key)).not.toContain("OTH-1");
  });
});

describe("outcomeOf", () => {
  const timer = (state: "running" | "paused" | "achieved" | "breached" | "canceled", over: Record<string, unknown> = {}) =>
    ({ metric: "next_response" as const, state, targetMs: 1, startedAt: 0, consumedMs: 0, resumedAt: null, dueAt: null, finishedAt: null, ...over });
  it("any breach is missed; else the open timer; else met; else canceled", () => {
    expect(outcomeOf("first_response", [timer("achieved")])).toBeNull();
    expect(outcomeOf("next_response", [timer("breached", { finishedAt: 5 }), timer("achieved", { finishedAt: 7 })])).toMatchObject({ outcome: "missed", missed: 1, timers: 2, due_at: new Date(5).toISOString(), finished_at: new Date(7).toISOString() });
    expect(outcomeOf("next_response", [timer("paused")])).toMatchObject({ due_at: null, finished_at: null });
    expect(outcomeOf("next_response", [timer("achieved"), timer("running", { dueAt: 9 })])).toMatchObject({ outcome: "running", due_at: new Date(9).toISOString() });
    expect(outcomeOf("next_response", [timer("achieved"), timer("paused")])).toMatchObject({ outcome: "paused" });
    expect(outcomeOf("next_response", [timer("canceled"), timer("achieved")])).toMatchObject({ outcome: "met" });
    expect(outcomeOf("next_response", [timer("canceled")])).toMatchObject({ outcome: "canceled" });
  });
});
