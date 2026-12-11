import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { count, eq } from "drizzle-orm";
import { newId } from "@tickzy/shared";
import { WEEKDAYS } from "@tickzy/shared/sla";
import { schema, withWorkspace } from "@tickzy/db";
import { auth, setupTestApp } from "../../test-helpers.ts";
import { createIssue } from "../issues/domain.ts";

// T-403b-2: POST /v1/sla/setup (+ /preview) — onboarding step 5: business hours and a default policy in one
// transaction; the preview runs the same writes and rolls them back. Admin only, validated, tenant-isolated.
let t: Awaited<ReturnType<typeof setupTestApp>>;
let alice: string;
let bob: string;
let ws: string;
let otherWs: string;
const M = 60_000;
const inWs = <T>(fn: (tx: Parameters<Parameters<typeof withWorkspace>[2]>[0]) => Promise<T>, w = ws) => withWorkspace(t.database.db, { workspaceId: w }, fn);
const post = (url: string, payload: unknown, u = alice, w = ws) => t.app.inject({ method: "POST", url, headers: auth(u, w), payload: payload as Record<string, unknown> });

// Day D (UTC) three days ago: the issue opens at 01:00 and is answered at 03:00. A 60-minute first response is missed
// around the clock, but met when D is a holiday in the business schedule (the clock only starts the next day).
const now = new Date();
const D = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 3));
const DATE = D.toISOString().slice(0, 10);
const OPENED = D.getTime() + 60 * M;
const REPLIED = D.getTime() + 180 * M;
const allDay = Object.fromEntries(WEEKDAYS.map((d) => [d, [{ start: "00:00", end: "24:00" }]]));
const body = (o: { schedule?: Record<string, unknown>; policy?: Record<string, unknown> } = {}) => ({
  schedule: { name: "Support hours", timezone: "UTC", weekly: allDay, overrides: [{ date: DATE, name: "Holiday", hours: [] }], ...o.schedule },
  policy: { name: "Default", targets: { first_response: { minutes: 60, business_hours: true }, resolution: { minutes: 2880, business_hours: false } }, ...o.policy },
});
const counts = async (w = ws) => inWs(async (tx) => ({
  schedules: (await tx.select({ n: count() }).from(schema.businessSchedules))[0]!.n,
  policies: (await tx.select({ n: count() }).from(schema.slaPolicies))[0]!.n,
  audit: (await tx.select({ n: count() }).from(schema.auditLog))[0]!.n,
}), w);

let answered: string;
beforeAll(async () => {
  t = await setupTestApp();
  alice = await t.createUser("alice@example.com");
  bob = await t.createUser("bob@example.com");
  const mk = async (slug: string, prefix: string) => (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: slug, slug, issue_prefix: prefix } })).json().id as string;
  ws = await mk("acme", "ACME");
  otherWs = await mk("other", "OTH");
  await inWs((tx) => tx.insert(schema.memberships).values({ id: newId("membership"), workspaceId: ws, userId: bob, role: "agent" }));
  // One email issue with a real timeline: opened at 01:00 on D, answered publicly at 03:00.
  answered = await inWs(async (tx) => {
    const conversation = newId("conversation");
    await tx.insert(schema.conversations).values({ id: conversation, workspaceId: ws, channelKind: "email" });
    const issue = await createIssue(tx, ws, { type: "system", id: null }, { title: "Answered after two hours", channelKind: "email" });
    await tx.insert(schema.messages).values({ id: newId("message"), workspaceId: ws, conversationId: conversation, issueId: issue.id, direction: "out", visibility: "public",
      authorType: "member", bodyText: "x", source: "email", createdAt: new Date(REPLIED) });
    return issue.id;
  });
  await t.owner.query("UPDATE issues SET created_at = $1 WHERE id = $2", [new Date(OPENED), answered]);
  await t.owner.query("UPDATE issue_events SET created_at = $1 WHERE issue_id = $2 AND type = 'issue.created'", [new Date(OPENED), answered]);
});
afterAll(async () => { await t.teardown(); });

describe("SLA setup template (onboarding step 5)", () => {
  it("previews the default policy on recent issues with the new business hours, and keeps nothing", async () => {
    const before = await counts();
    const res = await post("/v1/sla/setup/preview", body());
    expect(res.statusCode).toBe(200);
    const result = res.json();
    expect(result.summary).toMatchObject({ issues: 1, matched: 1, other_policy: 0, no_policy: 0, met: 0, missed: 1, running: 0 });
    const row = result.data[0];
    expect(row.id).toBe(answered);
    expect(row.match).toEqual({ kind: "draft" });
    // D is a holiday: the business clock started on D+1, so the 03:00 reply met the 60-minute target.
    expect(row.outcomes.find((o: { metric: string }) => o.metric === "first_response")).toMatchObject({ outcome: "met", finished_at: new Date(REPLIED).toISOString() });
    // Resolution counts around the clock (business_hours: false): 48 h from 01:00 on D have passed → missed.
    expect(row.outcomes.find((o: { metric: string }) => o.metric === "resolution")).toMatchObject({ outcome: "missed", due_at: new Date(OPENED + 2880 * M).toISOString() });
    expect(await counts()).toEqual(before);

    // The same targets around the clock: the first response was missed.
    const clock = await post("/v1/sla/setup/preview", body({ policy: { name: "Default", targets: { first_response: { minutes: 60, business_hours: false } } } }));
    expect(clock.json().data[0].outcomes[0]).toMatchObject({ metric: "first_response", outcome: "missed", due_at: new Date(OPENED + 60 * M).toISOString() });
    expect(await counts()).toEqual(before);
  });

  it("creates the schedule and a catch-all policy last in the order, in one go; new issues get it", async () => {
    const first = await post("/v1/sla/policies", { name: "Urgent", enabled: false, conditions: { priority: ["urgent"] }, targets: { first_response: { minutes: 15 } } });
    expect(first.statusCode).toBe(201);
    const before = await counts();
    const res = await post("/v1/sla/setup", body());
    expect(res.statusCode).toBe(201);
    const { schedule, policy } = res.json();
    expect(schedule).toMatchObject({ name: "Support hours", timezone: "UTC", overrides: [{ date: DATE, name: "Holiday", hours: [] }], archived: false });
    expect(policy).toMatchObject({
      name: "Default", enabled: true, position: 1, conditions: {}, pause_resolution_in: ["waiting_on_customer"], warn_percent: 80,
      targets: { first_response: { minutes: 60, schedule_ids: [schedule.id] }, resolution: { minutes: 2880, schedule_ids: [] } },
    });
    expect(await counts()).toEqual({ schedules: before.schedules + 1, policies: before.policies + 1, audit: before.audit + 2 });
    const audit = await inWs((tx) => tx.select({ action: schema.auditLog.action, actor: schema.auditLog.actorId }).from(schema.auditLog)
      .where(eq(schema.auditLog.targetId, policy.id)));
    expect(audit).toEqual([{ action: "sla.policy_created", actor: alice }]);

    const created = await t.app.inject({ method: "POST", url: "/v1/issues", headers: auth(alice, ws), payload: { title: "New after setup" } });
    expect(created.statusCode).toBe(201);
    const timers = await inWs((tx) => tx.select({ policy: schema.slaTargets.policyId, metric: schema.slaTargets.metric, schedules: schema.slaTargets.scheduleIds, state: schema.slaTargets.state })
      .from(schema.slaTargets).where(eq(schema.slaTargets.issueId, created.json().id)));
    expect(timers.sort((a, b) => a.metric.localeCompare(b.metric))).toEqual([
      { policy: policy.id, metric: "first_response", schedules: [schedule.id], state: "running" },
      { policy: policy.id, metric: "resolution", schedules: [], state: "running" },
    ]);
  });

  it("is all or nothing: a taken policy or schedule name creates neither", async () => {
    const before = await counts();
    const policyTaken = await post("/v1/sla/setup", body({ schedule: { name: "Another schedule" } })); // "Default" exists now
    expect(policyTaken.statusCode).toBe(409);
    expect(policyTaken.json().error.message).toContain('A policy named "Default"');
    const scheduleTaken = await post("/v1/sla/setup", body({ policy: { name: "Second", targets: { first_response: { minutes: 30, business_hours: true } } } }));
    expect(scheduleTaken.statusCode).toBe(409);
    expect(scheduleTaken.json().error.message).toContain('A schedule named "Support hours"');
    // The preview reports the same conflict before anything is saved.
    expect((await post("/v1/sla/setup/preview", body({ schedule: { name: "Another schedule" } }))).statusCode).toBe(409);
    expect(await counts()).toEqual(before);
  });

  it("validates like Settings: at least one target, real time zones, whole minutes, no unknown fields", async () => {
    const bad = [
      body({ policy: { name: "X", targets: {} } }),
      body({ policy: { name: "X", targets: { first_response: { minutes: 0, business_hours: true } } } }),
      body({ policy: { name: "X", targets: { first_response: { minutes: 1.5, business_hours: true } } } }),
      body({ policy: { name: "X", targets: { first_response: { minutes: 60 } } } }),
      body({ policy: { name: "X", targets: { first_response: { minutes: 60, business_hours: true, schedule_ids: [] } } } }),
      body({ policy: { name: "X", conditions: { priority: ["urgent"] }, targets: { first_response: { minutes: 60, business_hours: true } } } }),
      body({ policy: { name: " ", targets: { first_response: { minutes: 60, business_hours: true } } } }),
      body({ schedule: { name: "Y", timezone: "Mars/Olympus" } }),
      body({ schedule: { name: "Y", weekly: Object.fromEntries(WEEKDAYS.map((d) => [d, []])), overrides: [] } }),
      { ...body(), extra: true },
    ];
    for (const b of bad) {
      for (const url of ["/v1/sla/setup", "/v1/sla/setup/preview"]) expect((await post(url, b)).statusCode, `${url} ${JSON.stringify(b).slice(0, 160)}`).toBe(422);
    }
    // Found here: Settings' own create and edit refused a schedule closed all week only in the browser, not in the API.
    const closed = Object.fromEntries(WEEKDAYS.map((d) => [d, []]));
    expect((await post("/v1/business-schedules", { name: "Never open", timezone: "UTC", weekly: closed, overrides: [] })).statusCode).toBe(422);
    const open = await post("/v1/business-schedules", { name: "Open", timezone: "UTC", weekly: allDay, overrides: [] });
    const patch = await t.app.inject({ method: "PATCH", url: `/v1/business-schedules/${open.json().id}`, headers: auth(alice, ws), payload: { weekly: closed } });
    expect(patch.statusCode).toBe(422);
  });

  it("is for admins of this workspace only, and previews only this workspace's issues", async () => {
    expect((await post("/v1/sla/setup", body({ schedule: { name: "Bob's" }, policy: { name: "Bob's" } }), bob)).statusCode).toBe(403);
    expect((await post("/v1/sla/setup/preview", body(), bob)).statusCode).toBe(403);
    const before = await counts(otherWs);
    const other = await post("/v1/sla/setup/preview", body(), alice, otherWs);
    expect(other.statusCode).toBe(200);
    expect(other.json().summary.issues).toBe(0);
    expect(await counts(otherWs)).toEqual(before);
    const apiToken = await t.app.inject({ method: "POST", url: "/v1/sla/setup", headers: { authorization: "Bearer tkz_not_a_real_token" }, payload: body() });
    expect(apiToken.statusCode).toBe(401);
  });
});
