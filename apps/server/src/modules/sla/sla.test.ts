import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asc, eq, sql } from "drizzle-orm";
import { newId } from "@tickzy/shared";
import { addBusinessMs, businessScheduleSchema, WEEKDAYS } from "@tickzy/shared/sla";
import { schema, withWorkspace } from "@tickzy/db";
import { auth, setupTestApp } from "../../test-helpers.ts";
import { applyMessageToIssue, changeStatus } from "../issues/domain.ts";
import { runSlaChecks } from "./checker.ts";

// T-402a (ADR-046): SLA settings API, policy matching, timers persisted with issue changes, checker, isolation.
let t: Awaited<ReturnType<typeof setupTestApp>>;
let alice: string; // admin
let bob: string; // agent
let ws: string;
let otherWs: string;
const M = 60_000;
const H = (u = alice, w = ws) => auth(u, w);
const inWs = <T>(fn: (tx: Parameters<Parameters<typeof withWorkspace>[2]>[0]) => Promise<T>, w = ws) => withWorkspace(t.database.db, { workspaceId: w }, fn);
const api = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown, u = alice, w = ws) =>
  t.app.inject({ method, url, headers: H(u, w), ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
const allDay = Object.fromEntries(WEEKDAYS.map((d) => [d, [{ start: "00:00", end: "24:00" }]]));
const targetsOf = (issueId: string, w = ws) => inWs((tx) => tx.select().from(schema.slaTargets).where(eq(schema.slaTargets.issueId, issueId)).orderBy(asc(schema.slaTargets.createdAt), asc(schema.slaTargets.id)), w);
const issueRow = async (id: string) => (await inWs((tx) => tx.select().from(schema.issues).where(eq(schema.issues.id, id))))[0]!;
const newIssue = async (payload: Record<string, unknown>) => {
  const res = await api("POST", "/v1/issues", { title: "Export fails", ...payload });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; key: string; sla: { metric: string; state: string; due_at: string | null; target_minutes: number }[] };
};
const customerWrites = (issueId: string, at: number) => inWs((tx) => applyMessageToIssue(tx, ws, issueId, "customer_public", newId("message"), new Date(at)));
const teamReplies = (issueId: string, at: number) => inWs((tx) => applyMessageToIssue(tx, ws, issueId, "team_public", newId("message"), new Date(at)));
const userActor = () => ({ type: "user" as const, id: alice });

let urgentPolicy: string;
let defaultPolicy: string;
let schedule: string;

beforeAll(async () => {
  t = await setupTestApp();
  alice = await t.createUser("alice@example.com");
  bob = await t.createUser("bob@example.com");
  const mk = async (slug: string, prefix: string) => (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: slug, slug, issue_prefix: prefix } })).json().id as string;
  ws = await mk("acme", "ACME");
  otherWs = await mk("other", "OTH");
  await inWs((tx) => tx.insert(schema.memberships).values({ id: newId("membership"), workspaceId: ws, userId: bob, role: "agent" }));
});
afterAll(async () => { await t.teardown(); });

describe("SLA settings API", () => {
  it("creates schedules and policies (admin only, validated, audited)", async () => {
    expect((await api("GET", "/v1/sla/policies", undefined, bob)).statusCode).toBe(403);
    expect((await api("POST", "/v1/business-schedules", { name: "Round the clock", timezone: "UTC", weekly: allDay, overrides: [] }, bob)).statusCode).toBe(403);
    expect((await api("POST", "/v1/business-schedules", { name: "Bad", timezone: "Mars/Base", weekly: allDay, overrides: [] })).statusCode).toBe(422);
    expect((await api("POST", "/v1/business-schedules", { name: "Bad", timezone: "UTC", weekly: { ...allDay, mon: [{ start: "18:00", end: "09:00" }] }, overrides: [] })).statusCode).toBe(422);
    const s = await api("POST", "/v1/business-schedules", { name: "Round the clock", timezone: "UTC", weekly: allDay, overrides: [] });
    expect(s.statusCode).toBe(201);
    schedule = s.json().id;
    expect((await api("POST", "/v1/business-schedules", { name: "round THE clock", timezone: "UTC", weekly: allDay, overrides: [] })).statusCode).toBe(409);

    expect((await api("POST", "/v1/sla/policies", { name: "Empty", targets: {} })).statusCode).toBe(422);
    expect((await api("POST", "/v1/sla/policies", { name: "Ghost", targets: { first_response: { minutes: 60, schedule_ids: [newId("businessSchedule")] } } })).statusCode).toBe(422);
    const def = await api("POST", "/v1/sla/policies", { name: "Default", targets: { first_response: { minutes: 240 }, resolution: { minutes: 2880 } } });
    expect(def.statusCode).toBe(201);
    expect(def.json()).toMatchObject({ position: 0, enabled: true, pause_resolution_in: ["waiting_on_customer"], warn_percent: 80 });
    defaultPolicy = def.json().id;
    const urgent = await api("POST", "/v1/sla/policies", {
      name: "Urgent", conditions: { priority: ["urgent"] }, pause_resolution_in: ["waiting_on_customer", "blocked"],
      targets: { first_response: { minutes: 60, schedule_ids: [schedule] }, next_response: { minutes: 120, schedule_ids: [schedule] }, follow_up: { minutes: 240 }, resolution: { minutes: 480, schedule_ids: [schedule] } },
    });
    expect(urgent.statusCode).toBe(201);
    urgentPolicy = urgent.json().id;
    expect((await api("POST", "/v1/sla/policies/reorder", { ids: [urgentPolicy] })).statusCode).toBe(422); // must list all
    const re = await api("POST", "/v1/sla/policies/reorder", { ids: [urgentPolicy, defaultPolicy] });
    expect(re.json().data.map((p: { id: string }) => p.id)).toEqual([urgentPolicy, defaultPolicy]);
    // A schedule in use cannot be archived.
    expect((await api("PATCH", `/v1/business-schedules/${schedule}`, { archived: true })).statusCode).toBe(409);
    const audit = await inWs((tx) => tx.select({ action: schema.auditLog.action }).from(schema.auditLog).where(sql`${schema.auditLog.action} LIKE 'sla.%'`));
    expect(audit.map((a) => a.action).sort()).toEqual(["sla.policies_reordered", "sla.policy_created", "sla.policy_created", "sla.schedule_created"]);
  });

  it("is tenant-isolated: other workspaces see nothing and cannot use our schedules", async () => {
    expect((await api("GET", "/v1/sla/policies", undefined, alice, otherWs)).json().data).toEqual([]);
    expect((await api("GET", "/v1/business-schedules", undefined, alice, otherWs)).json().data).toEqual([]);
    expect((await api("PATCH", `/v1/sla/policies/${urgentPolicy}`, { enabled: false }, alice, otherWs)).statusCode).toBe(404);
    expect((await api("POST", "/v1/sla/policies", { name: "Steal", targets: { first_response: { minutes: 5, schedule_ids: [schedule] } } }, alice, otherWs)).statusCode).toBe(422);
    for (const table of [schema.businessSchedules, schema.slaPolicies, schema.slaTargets]) {
      expect(await t.database.db.select().from(table)).toHaveLength(0); // no tenant context → nothing
    }
  });
});

describe("SLA timers follow the issue", () => {
  it("matches the first policy by order and starts first response + resolution", async () => {
    const normal = await newIssue({ priority: "normal" });
    expect((await issueRow(normal.id)).slaPolicyId).toBe(defaultPolicy);
    expect(normal.sla.map((s) => [s.metric, s.state, s.target_minutes])).toEqual([["first_response", "running", 240], ["resolution", "running", 2880]]);
    const urgent = await newIssue({ priority: "urgent" });
    expect((await issueRow(urgent.id)).slaPolicyId).toBe(urgentPolicy);
    const created = (await issueRow(urgent.id)).createdAt.getTime();
    expect(urgent.sla[0]).toMatchObject({ metric: "first_response", state: "running", due_at: new Date(created + 60 * M).toISOString() });
    const [fr] = await targetsOf(urgent.id);
    expect(fr!.warnAt!.getTime()).toBe(created + 48 * M); // 80 %
  });

  it("records reply, pause, next response and resolution as the conversation goes", async () => {
    const issue = await newIssue({ priority: "urgent" });
    const t0 = (await issueRow(issue.id)).createdAt.getTime();
    await teamReplies(issue.id, t0 + 10 * M); // → waiting on customer: resolution pauses
    let rows = await targetsOf(issue.id);
    expect(rows.map((r) => [r.metric, r.state])).toEqual([["first_response", "achieved"], ["resolution", "paused"]]);
    expect(rows[0]!.consumedMs).toBe(10 * M);
    expect(rows[1]).toMatchObject({ consumedMs: 10 * M, dueAt: null, warnAt: null });
    await customerWrites(issue.id, t0 + 70 * M); // → waiting on us: resolution resumes, next response starts
    rows = await targetsOf(issue.id);
    expect(rows.map((r) => [r.metric, r.state])).toEqual([["first_response", "achieved"], ["resolution", "running"], ["next_response", "running"]]);
    expect(rows[1]!.dueAt!.getTime()).toBe(t0 + 70 * M + 470 * M);
    expect(rows[2]!.dueAt!.getTime()).toBe(t0 + 190 * M);
    await inWs((tx) => changeStatus(tx, ws, userActor(), issue.id, { category: "resolved" }, { now: new Date(t0 + 100 * M) }));
    rows = await targetsOf(issue.id);
    expect(rows.map((r) => [r.metric, r.state])).toEqual([["first_response", "achieved"], ["resolution", "achieved"], ["next_response", "canceled"]]);
    expect(rows[1]!.consumedMs).toBe(40 * M);
  });

  it("follow-up runs while blocked; a reply after the deadline is a breach, announced once", async () => {
    const issue = await newIssue({ priority: "urgent" });
    const t0 = (await issueRow(issue.id)).createdAt.getTime();
    await teamReplies(issue.id, t0 + 5 * M);
    await inWs((tx) => changeStatus(tx, ws, userActor(), issue.id, { category: "blocked" }, { now: new Date(t0 + 6 * M) }));
    let rows = await targetsOf(issue.id);
    expect(rows.map((r) => [r.metric, r.state])).toEqual([["first_response", "achieved"], ["resolution", "paused"], ["follow_up", "running"]]);
    await teamReplies(issue.id, t0 + 6 * M + 300 * M); // 5 h later: the 4 h follow-up was missed
    rows = await targetsOf(issue.id);
    expect(rows.map((r) => [r.metric, r.state])).toEqual([["first_response", "achieved"], ["resolution", "paused"], ["follow_up", "breached"], ["follow_up", "running"]]);
    expect(rows[2]!.finishedAt!.getTime()).toBe(t0 + 6 * M + 240 * M);
    const events = await inWs((tx) => tx.select().from(schema.issueEvents).where(sql`${schema.issueEvents.issueId} = ${issue.id} AND ${schema.issueEvents.type} LIKE 'sla.%'`));
    expect(events.map((e) => [e.type, e.data.metric])).toEqual([["sla.breached", "follow_up"]]);
  });

  it("the checker warns once and breaches once, at the deadline", async () => {
    const issue = await newIssue({ priority: "urgent" });
    const t0 = (await issueRow(issue.id)).createdAt.getTime();
    const outbox = async () => (await inWs((tx) => tx.select().from(schema.outbox).where(sql`${schema.outbox.type} LIKE 'sla.%' AND ${schema.outbox.payload}->>'issue_id' = ${issue.id}`))).map((o) => o.type);
    expect(await runSlaChecks(t.database.db, new Date(t0 + 47 * M))).toEqual({ breached: 0, warned: 0 });
    expect((await runSlaChecks(t.database.db, new Date(t0 + 48 * M))).warned).toBeGreaterThanOrEqual(1);
    expect(await runSlaChecks(t.database.db, new Date(t0 + 49 * M))).toEqual({ breached: 0, warned: 0 }); // once
    expect(await outbox()).toEqual(["sla.warning"]);
    await runSlaChecks(t.database.db, new Date(t0 + 60 * M));
    await runSlaChecks(t.database.db, new Date(t0 + 61 * M));
    const [fr] = await targetsOf(issue.id);
    expect(fr).toMatchObject({ state: "breached", consumedMs: 60 * M, dueAt: null });
    expect(fr!.finishedAt!.getTime()).toBe(t0 + 60 * M);
    expect(await outbox()).toEqual(["sla.warning", "sla.breached"]);
    // The API shows it.
    const dto = (await api("GET", `/v1/issues/${issue.key}`)).json();
    expect(dto.sla.find((s: { metric: string }) => s.metric === "first_response")).toMatchObject({ state: "breached", finished_at: new Date(t0 + 60 * M).toISOString() });
    // The cross-tenant lookup returns ids only.
    const due = await t.database.db.execute(sql`SELECT * FROM sla_targets_due(${new Date(t0 + 10_000 * M).toISOString()}::timestamptz, 5)`);
    expect(Object.keys(due.rows[0] ?? { workspace_id: 1, target_id: 1 }).sort()).toEqual(["target_id", "workspace_id"]);
  });

  it("a timer resumed after its warning threshold warns at once; concurrent checkers warn only once", async () => {
    const issue = await newIssue({ priority: "urgent" });
    const t0 = (await issueRow(issue.id)).createdAt.getTime();
    await teamReplies(issue.id, t0 + 400 * M); // resolution (480 min) pauses after 400 min > 80 %
    await customerWrites(issue.id, t0 + 500 * M); // resumes
    const resolution = (await targetsOf(issue.id)).find((r) => r.metric === "resolution")!;
    expect(resolution).toMatchObject({ state: "running", consumedMs: 400 * M });
    expect(resolution.warnAt!.getTime()).toBe(t0 + 500 * M);
    const at = new Date(t0 + 501 * M);
    await Promise.all([runSlaChecks(t.database.db, at), runSlaChecks(t.database.db, at), runSlaChecks(t.database.db, at)]);
    const warnings = await inWs((tx) => tx.select().from(schema.issueEvents).where(sql`${schema.issueEvents.issueId} = ${issue.id} AND ${schema.issueEvents.type} = 'sla.warning'`));
    expect(warnings.map((w) => w.data.metric)).toEqual(["resolution"]); // exactly once (next response warns at 596 min)
  });

  it("a running timer keeps counting in the schedules it started with when the policy changes", async () => {
    const issue = await newIssue({ priority: "urgent" });
    const t0 = (await issueRow(issue.id)).createdAt.getTime();
    const rare = await api("POST", "/v1/business-schedules", { name: "Rarely open", timezone: "UTC", weekly: { ...Object.fromEntries(WEEKDAYS.map((d) => [d, []])), sun: [{ start: "03:00", end: "03:01" }] }, overrides: [] });
    expect(rare.statusCode).toBe(201);
    const policy = (await api("GET", "/v1/sla/policies")).json().data.find((p: { id: string }) => p.id === urgentPolicy);
    expect((await api("PATCH", `/v1/sla/policies/${urgentPolicy}`, { targets: { ...policy.targets, first_response: { minutes: 60, schedule_ids: [rare.json().id] } } })).statusCode).toBe(200);
    await teamReplies(issue.id, t0 + 10 * M);
    const [fr] = await targetsOf(issue.id);
    expect(fr).toMatchObject({ metric: "first_response", state: "achieved", consumedMs: 10 * M, scheduleIds: [schedule] });
    await api("PATCH", `/v1/sla/policies/${urgentPolicy}`, { targets: policy.targets }); // restore
  });

  it("raising the priority switches policy; running timers keep their amount, untracked metrics are canceled", async () => {
    await api("PATCH", `/v1/sla/policies/${defaultPolicy}`, { targets: { first_response: { minutes: 240 }, next_response: { minutes: 600 } } }); // no resolution any more
    const issue = await newIssue({ priority: "urgent" });
    expect((await api("PATCH", `/v1/issues/${issue.key}`, { priority: "low" })).statusCode).toBe(200);
    expect((await issueRow(issue.id)).slaPolicyId).toBe(defaultPolicy);
    const rows = await targetsOf(issue.id);
    expect(rows.map((r) => [r.metric, r.state, r.targetMs / M])).toEqual([["first_response", "running", 60], ["resolution", "canceled", 480]]);
    // A new issue under the edited policy has no resolution timer (policy edits apply to timers that start later).
    expect((await newIssue({ priority: "low" })).sla.map((s) => s.metric)).toEqual(["first_response"]);
  });

  it("editing a schedule's hours moves running deadlines and keeps the time already counted", async () => {
    const issue = await newIssue({ priority: "urgent" });
    const [before] = await targetsOf(issue.id);
    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const res = await api("PATCH", `/v1/business-schedules/${schedule}`, { overrides: [{ date: today, name: "Closed", hours: [] }, { date: tomorrow, hours: [] }] });
    expect(res.statusCode).toBe(200);
    const [after] = await targetsOf(issue.id);
    expect(after!.state).toBe("running");
    expect(after!.consumedMs).toBe(after!.resumedAt!.getTime() - before!.startedAt.getTime()); // counted 24/7 until the edit
    const cal = [businessScheduleSchema.parse({ timezone: "UTC", weekly: allDay, overrides: [{ date: today, name: "Closed", hours: [] }, { date: tomorrow, hours: [] }] })];
    expect(after!.dueAt!.getTime()).toBe(addBusinessMs(cal, after!.resumedAt!.getTime(), after!.targetMs - after!.consumedMs));
    expect(after!.dueAt!.getTime()).toBeGreaterThan(Date.parse(`${tomorrow}T23:59:59Z`)); // pushed past the closed days
    const audit = await inWs((tx) => tx.select().from(schema.auditLog).where(eq(schema.auditLog.action, "sla.schedule_updated")));
    expect(audit[0]!.metadata).toMatchObject({ hours_changed: true });
    expect((audit[0]!.metadata as { running_timers_moved: number }).running_timers_moved).toBeGreaterThanOrEqual(1);
  });

  it("issues without a matching policy have no timers", async () => {
    await api("PATCH", `/v1/sla/policies/${defaultPolicy}`, { enabled: false });
    const issue = await newIssue({ priority: "low" });
    expect(issue.sla).toEqual([]);
    expect((await issueRow(issue.id)).slaPolicyId).toBeNull();
    await teamReplies(issue.id, Date.now());
    expect(await targetsOf(issue.id)).toEqual([]);
  });
});
