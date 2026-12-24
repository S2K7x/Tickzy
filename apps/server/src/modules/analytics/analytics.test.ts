import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { newId } from "@tickzy/shared";
import { withWorkspace, type ChannelKind } from "@tickzy/db";
import { auth, setupTestApp } from "../../test-helpers.ts";
import { applyMessageToIssue, changeStatus, createIssue } from "../issues/domain.ts";
import { runSlaChecks } from "../sla/checker.ts";
import { recomputeDay, runMetricsRollup } from "./rollup.ts";
import { resolveRange } from "./service.ts";

/** Analytics rollups and the overview endpoint (T-405, FR-10.1, ADR-052): SQL fixtures with hand-computed numbers. */
let t: Awaited<ReturnType<typeof setupTestApp>>;
let alice: string; let olga: string;
let ws: string; let otherWs: string;
let policyId: string;
const ids: Record<string, string> = {};

const inWs = <T>(fn: (tx: Parameters<Parameters<typeof withWorkspace>[2]>[0]) => Promise<T>, w = ws) => withWorkspace(t.database.db, { workspaceId: w }, fn);
const overview = async (q = "from=2026-03-01&to=2026-03-07", u = alice, w = ws) => t.app.inject({ url: `/v1/analytics/overview?${q}`, headers: auth(u, w) });
const ok = async (q?: string) => { const res = await overview(q); expect(res.statusCode, res.body).toBe(200); return res.json(); };
const drain = async () => { let total = 0; for (;;) { const r = await runMetricsRollup(t.database.db); expect(r.failed).toBe(0); total += r.days; if (r.days === 0) return total; } };

/** Creates an issue through the domain code, then moves its clock to the fixture's times (owner connection). */
async function fixture(name: string, channel: ChannelKind, at: { created: string; first?: string; resolved?: string; closed?: string; category?: string }, w = ws) {
  const issue = await inWs((tx) => createIssue(tx, w, { type: "user", id: alice }, { title: name, channelKind: channel }), w);
  const category = at.category ?? (at.closed ? "closed" : at.resolved ? "resolved" : "triage");
  await t.owner.query(
    `UPDATE issues SET created_at = $2, first_response_at = $3, resolved_at = $4, closed_at = $5, status_category = $6,
       status_id = (SELECT id FROM statuses s WHERE s.workspace_id = issues.workspace_id AND s.category = $6 AND s.is_default)
     WHERE id = $1`,
    [issue.id, at.created, at.first ?? null, at.resolved ?? null, at.closed ?? null, category],
  );
  ids[name] = issue.id;
  return issue.id;
}
async function timer(issue: string, metric: string, state: "achieved" | "breached" | "canceled", finished: string, w = ws) {
  await t.owner.query(
    `INSERT INTO sla_targets (id, workspace_id, issue_id, policy_id, metric, state, target_ms, started_at, consumed_ms, finished_at)
     VALUES ($1, $2, $3, $4, $5, $6, 900000, $7::timestamptz - interval '1 hour', 0, $7)`,
    [newId("slaTarget"), w, issue, policyId, metric, state, finished],
  );
}

beforeAll(async () => {
  t = await setupTestApp();
  alice = await t.createUser("alice@example.com");
  olga = await t.createUser("olga@example.com");
  ws = (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: "acme", slug: "acme", issue_prefix: "ACME" } })).json().id;
  otherWs = (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(olga), payload: { name: "other", slug: "other", issue_prefix: "OTH" } })).json().id;

  // Range 2026-03-01 … 03-07 (previous period 02-22 … 02-28). D1 = 03-02, D2 = 03-03, D3 = 03-04.
  await fixture("A", "email", { created: "2026-03-02T10:00:00Z", first: "2026-03-02T10:30:00Z", resolved: "2026-03-03T10:00:00Z" }); // FRT 1800, res 86400
  await fixture("B", "email", { created: "2026-03-02T23:30:00Z", first: "2026-03-03T00:30:00Z", category: "waiting_on_customer" }); // FRT 3600 on D2
  await fixture("C", "slack", { created: "2026-03-03T08:00:00Z", first: "2026-03-03T08:10:00Z", closed: "2026-03-04T08:00:00Z" }); // FRT 600, closed unresolved: 86400
  await fixture("D", "slack", { created: "2026-03-03T09:00:00Z", first: "2026-03-03T09:05:00Z", category: "ignored" }); // excluded everywhere
  await fixture("E", "widget", { created: "2026-03-02T12:00:00Z" }); // open, unanswered
  await fixture("F", "email", { created: "2026-03-07T23:59:59Z" }); // last second of the range
  await fixture("G", "email", { created: "2026-03-08T00:00:00Z" }); // first second after it
  await fixture("P", "email", { created: "2026-02-25T10:00:00Z", first: "2026-02-25T11:00:00Z", resolved: "2026-02-26T10:00:00Z" }); // previous period
  await fixture("M", "email", { created: "2026-03-02T09:00:00Z", first: "2026-03-02T09:10:00Z", closed: "2026-03-03T11:00:00Z" }); // merged into A: not an issue of its own
  await t.owner.query("UPDATE issues SET merged_into_issue_id = $2 WHERE id = $1", [ids.M, ids.A]);
  await fixture("X", "email", { created: "2026-03-02T10:00:00Z", first: "2026-03-02T10:01:00Z" }, otherWs); // another tenant

  // SLA timers (the policy is created after the issues, so no timers started by themselves).
  const res = await t.app.inject({ method: "POST", url: "/v1/sla/policies", headers: auth(alice, ws), payload: { name: "All", targets: { first_response: { minutes: 15 } } } });
  expect(res.statusCode, res.body).toBe(201);
  policyId = res.json().id;
  await timer(ids.A!, "first_response", "achieved", "2026-03-02T10:30:00Z");
  await timer(ids.A!, "resolution", "achieved", "2026-03-03T10:00:00Z");
  await timer(ids.B!, "first_response", "breached", "2026-03-02T23:45:00Z");
  await timer(ids.C!, "first_response", "achieved", "2026-03-03T08:10:00Z");
  await timer(ids.C!, "next_response", "breached", "2026-03-03T12:00:00Z");
  await timer(ids.D!, "first_response", "breached", "2026-03-03T09:15:00Z"); // ignored issue: not counted
  await timer(ids.E!, "first_response", "canceled", "2026-03-02T13:00:00Z"); // canceled: not counted
});
afterAll(async () => { await t.teardown(); });

const sla = (met: number, missed: number) => ({ met, missed, rate: met + missed ? met / (met + missed) : null });

describe("analytics rollups", () => {
  it("marks changed days dirty, says so in freshness, and computes them in the worker run", async () => {
    const before = await ok();
    expect(before.freshness.pending_days).toBeGreaterThan(0);
    expect(await drain()).toBeGreaterThan(0);
    const { rows } = await t.owner.query("SELECT count(*)::int AS n FROM metrics_dirty");
    expect(rows[0].n).toBe(0);
    const after = await ok();
    expect(after.freshness.pending_days).toBe(0);
    expect(after.freshness.computed_at).not.toBeNull();
  });

  it("computes the overview from the fixtures exactly (hand-computed numbers)", async () => {
    const o = await ok();
    expect(o.range).toEqual({ from: "2026-03-01", to: "2026-03-07", days: 7 });
    expect(o.previous_range).toEqual({ from: "2026-02-22", to: "2026-02-28" });
    expect(o.channels).toBeNull();
    expect(o.open_issues).toBe(4); // B, E, F, G now (ignored D and done A, C are not open)
    expect(o.current).toEqual({
      created: 5, resolved: 2, first_responses: 3,
      median_first_response_seconds: 1800, p90_first_response_seconds: 3240, median_resolution_seconds: 86400,
      sla: { ...sla(3, 2), by_metric: { first_response: sla(2, 1), next_response: sla(0, 1), follow_up: sla(0, 0), resolution: sla(1, 0) } },
    });
    expect(o.previous).toMatchObject({ created: 1, resolved: 1, first_responses: 1, median_first_response_seconds: 3600, median_resolution_seconds: 86400, sla: { met: 0, missed: 0, rate: null } });
    expect(o.by_channel).toEqual([{ channel: "email", created: 3, resolved: 1 }, { channel: "slack", created: 1, resolved: 1 }, { channel: "widget", created: 1, resolved: 0 }]);
    expect(o.series).toHaveLength(7);
    expect(o.series[0]).toEqual({ day: "2026-03-01", created: 0, created_by_channel: {}, resolved: 0, first_responses: 0, median_first_response_seconds: null });
    expect(o.series[1]).toEqual({ day: "2026-03-02", created: 3, created_by_channel: { email: 2, widget: 1 }, resolved: 0, first_responses: 1, median_first_response_seconds: 1800 });
    expect(o.series[2]).toEqual({ day: "2026-03-03", created: 1, created_by_channel: { slack: 1 }, resolved: 1, first_responses: 2, median_first_response_seconds: 2100 });
    expect(o.series[3]).toMatchObject({ day: "2026-03-04", created: 0, resolved: 1 });
    expect(o.series[6]).toMatchObject({ day: "2026-03-07", created: 1, created_by_channel: { email: 1 } });
    expect(o.ai_resolution_rate).toBeNull();
  });

  it("filters by channel (live open count included)", async () => {
    const o = await ok("from=2026-03-01&to=2026-03-07&channel=email");
    expect(o.channels).toEqual(["email"]);
    expect(o.open_issues).toBe(3); // B, F, G
    expect(o.current).toMatchObject({ created: 2 + 1, resolved: 1, first_responses: 2, median_first_response_seconds: 2700, median_resolution_seconds: 86400, sla: { met: 2, missed: 1 } });
    expect(o.by_channel).toEqual([{ channel: "email", created: 3, resolved: 1 }]);
    const two = await ok("from=2026-03-01&to=2026-03-07&channel=slack,widget");
    expect(two.current).toMatchObject({ created: 2, resolved: 1, first_responses: 1, sla: { met: 1, missed: 1 } });
  });

  it("matches the documented reference SQL run on the raw tables (metrics-definitions.md)", async () => {
    const doc = readFileSync("../../docs/blueprint/metrics-definitions.md", "utf8"); // tests run in apps/server
    const blocks = [...doc.matchAll(/```sql\n-- metric: (\w+)\n([\s\S]*?)```/g)].map((m) => ({ metric: m[1]!, query: m[2]! }));
    expect(blocks.map((b) => b.metric).sort()).toEqual(["created", "first_responses", "median_first_response_seconds", "median_resolution_seconds", "open_issues", "p90_first_response_seconds", "resolved", "sla_met", "sla_missed"]);
    for (const [from, to] of [["2026-03-01", "2026-03-07"], ["2026-02-22", "2026-02-28"], ["2026-03-03", "2026-03-03"]] as const) {
      const o = await ok(`from=${from}&to=${to}`);
      const expected: Record<string, unknown> = {
        open_issues: o.open_issues, created: o.current.created, first_responses: o.current.first_responses, resolved: o.current.resolved,
        median_first_response_seconds: o.current.median_first_response_seconds, p90_first_response_seconds: o.current.p90_first_response_seconds,
        median_resolution_seconds: o.current.median_resolution_seconds, sla_met: o.current.sla.met, sla_missed: o.current.sla.missed,
      };
      for (const b of blocks) {
        const params = b.metric === "open_issues" ? [ws] : [ws, from, to];
        const { rows } = await t.owner.query(b.query, params);
        expect({ metric: b.metric, from, value: rows[0].value }).toEqual({ metric: b.metric, from, value: expected[b.metric] });
      }
    }
  });

  it("follows changes made by the real write paths: reopen, ignore, a new reply, an SLA breach", async () => {
    // Reopening A (customer writes on the resolved issue) clears its resolution on 03-03.
    await inWs((tx) => applyMessageToIssue(tx, ws, ids.A!, "customer_public", newId("message"), new Date("2026-03-05T09:00:00Z")));
    // Ignoring B removes its creation, first response and SLA result.
    await inWs((tx) => changeStatus(tx, ws, { type: "user", id: alice }, ids.B!, { category: "ignored" }));
    expect((await ok()).freshness.pending_days).toBeGreaterThan(0);
    await drain();
    let o = await ok();
    expect(o.current).toMatchObject({ created: 4, resolved: 1, first_responses: 2, median_first_response_seconds: 1200, median_resolution_seconds: 86400 });
    expect(o.current.sla).toMatchObject({ met: 3, missed: 1 }); // A's resolution timer stays achieved (it finished); B's breach is gone
    expect(o.open_issues).toBe(4); // A (reopened), E, F, G
    expect(o.by_channel).toEqual([{ channel: "email", created: 2, resolved: 0 }, { channel: "slack", created: 1, resolved: 1 }, { channel: "widget", created: 1, resolved: 0 }]);

    // A real issue today: created, answered by the API, plus another that breaches its 15-minute first response.
    const today = new Date().toISOString().slice(0, 10);
    const created = await t.app.inject({ method: "POST", url: "/v1/issues", headers: auth(alice, ws), payload: { title: "Live" } });
    const live = created.json() as { id: string; key: string };
    expect((await t.app.inject({ method: "POST", url: `/v1/issues/${live.key}/messages`, headers: auth(alice, ws), payload: { body: "On it", visibility: "public" } })).statusCode).toBe(201);
    const late = (await t.app.inject({ method: "POST", url: "/v1/issues", headers: auth(alice, ws), payload: { title: "Late" } })).json() as { id: string };
    expect((await runSlaChecks(t.database.db, new Date(Date.now() + 16 * 60_000))).breached).toBe(1);
    await drain();
    o = await ok(`from=${today}&to=${today}`);
    expect(o.current).toMatchObject({ created: 2, first_responses: 1, resolved: 0 });
    // The breach finishes at its deadline (created + 15 min) and counts on that day — today unless that was after midnight.
    const deadlineDay = (await inWs((tx) => tx.execute(sql`SELECT to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d FROM sla_targets WHERE issue_id = ${late.id} AND state = 'breached'`))).rows[0]!.d as string;
    expect(o.current.sla.by_metric.first_response).toEqual(sla(1, deadlineDay === today ? 1 : 0));
    const onDeadlineDay = await ok(`from=${deadlineDay}&to=${deadlineDay}`);
    expect(onDeadlineDay.current.sla.by_metric.first_response.missed).toBe(1);
    expect(o.series[0].created_by_channel).toEqual({ ui: 2 });
  });

  it("recomputing is idempotent and never leaks across tenants", async () => {
    await drain();
    const before = await ok();
    expect(before.freshness.pending_days).toBe(0);
    await inWs((tx) => recomputeDay(tx, ws, "2026-03-02"));
    await inWs((tx) => recomputeDay(tx, ws, "2026-03-02"));
    expect({ ...(await ok()), freshness: null }).toEqual({ ...before, freshness: null });

    const other = await overview("from=2026-03-01&to=2026-03-07", olga, otherWs);
    expect(other.statusCode).toBe(200);
    expect(other.json().current).toMatchObject({ created: 1, first_responses: 1, median_first_response_seconds: 60 });
    // RLS: one tenant's context sees only its own rollup rows and marks.
    const rows = await inWs((tx) => tx.execute(sql`SELECT DISTINCT workspace_id FROM metrics_daily`), otherWs);
    expect(rows.rows).toEqual([{ workspace_id: otherWs }]);
    // A member of one workspace cannot read another's analytics.
    expect((await overview("", alice, otherWs)).statusCode).toBe(404);
    // The app role cannot write marks or rollups for another tenant, nor marks at all.
    const denied = (p: Promise<unknown>) => p.then(() => null, (e: { cause?: { message?: string } }) => e.cause?.message ?? "");
    expect(await denied(inWs((tx) => tx.execute(sql`INSERT INTO metrics_dirty (workspace_id, day) VALUES (${otherWs}, '2026-01-01')`), otherWs))).toMatch(/permission denied/);
    expect(await denied(inWs((tx) => tx.execute(sql`UPDATE metrics_daily SET created = 99`), otherWs))).toMatch(/permission denied/);
    expect(await denied(inWs((tx) => tx.execute(sql`INSERT INTO metrics_daily (workspace_id, day, channel) VALUES (${ws}, '2026-01-01', 'email')`), otherWs))).toMatch(/row-level security/);
  });

  it("marks exactly the days a change can move (triggers on issues and SLA timers)", async () => {
    const w3 = (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: "third", slug: "third", issue_prefix: "THR" } })).json().id as string;
    const marks = async () => (await t.owner.query("SELECT DISTINCT to_char(day, 'YYYY-MM-DD') AS d FROM metrics_dirty WHERE workspace_id = $1 ORDER BY 1", [w3])).rows.map((r) => r.d as string);
    const r = await fixture("R", "email", { created: "2026-05-01T10:00:00Z", resolved: "2026-05-03T10:00:00Z" }, w3);
    const i = await fixture("I", "email", { created: "2026-05-01T11:00:00Z", category: "waiting_on_us" }, w3);
    const polW3 = await t.app.inject({ method: "POST", url: "/v1/sla/policies", headers: auth(alice, w3), payload: { name: "All", targets: { first_response: { minutes: 15 } } } });
    const saved = policyId;
    policyId = polW3.json().id;
    await timer(i, "first_response", "breached", "2026-05-07T09:00:00Z", w3);
    policyId = saved;
    expect(await marks()).toEqual(expect.arrayContaining(["2026-05-01", "2026-05-03", "2026-05-07"]));
    await drain();
    expect(await marks()).toEqual([]);

    // Something no metric depends on: no marks.
    await inWs((tx) => tx.execute(sql`UPDATE issues SET priority = 'high', title = 'x' WHERE id = ${r}`), w3);
    expect(await marks()).toEqual([]);
    // Reopening: the old resolution day (and the issue's other days) — not the reopen day itself (nothing counts on it).
    await inWs((tx) => applyMessageToIssue(tx, w3, r, "customer_public", newId("message"), new Date("2026-05-09T09:00:00Z")), w3);
    expect(await marks()).toEqual(["2026-05-01", "2026-05-03"]);
    await drain();
    // Ignoring: the issue's days plus the day its SLA timer finished.
    await inWs((tx) => changeStatus(tx, w3, { type: "user", id: alice }, i, { category: "ignored" }), w3);
    expect(await marks()).toEqual(["2026-05-01", "2026-05-07"]);
    await drain();
    // A timer finishing: its finishing day (old and new when it moves).
    await t.owner.query("UPDATE sla_targets SET finished_at = '2026-05-12T09:00:00Z' WHERE issue_id = $1", [i]);
    expect(await marks()).toEqual(["2026-05-07", "2026-05-12"]);
    await drain();
  });

  it("drops marks of workspaces that no longer exist", async () => {
    await t.owner.query("INSERT INTO metrics_dirty (workspace_id, day) VALUES ('wsp_gone', '2026-03-01')");
    expect(await runMetricsRollup(t.database.db)).toEqual({ days: 0, failed: 0 });
    const { rows } = await t.owner.query("SELECT count(*)::int AS n FROM metrics_dirty");
    expect(rows[0].n).toBe(0);
  });

  it("validates the range and the channel list", async () => {
    expect((await overview("from=2026-03-08&to=2026-03-07")).statusCode).toBe(422);
    expect((await overview("from=2025-03-01&to=2026-03-07")).statusCode).toBe(422); // > 366 days
    expect((await overview("from=2025-03-07&to=2026-03-07")).statusCode).toBe(200); // exactly 366
    expect((await overview("from=2026-02-30&to=2026-03-07")).statusCode).toBe(422);
    expect((await overview("from=03/01/2026")).statusCode).toBe(422);
    expect((await overview("channel=fax")).statusCode).toBe(422);
    expect((await overview("extra=1")).statusCode).toBe(422);
    expect((await t.app.inject({ url: "/v1/analytics/overview" })).statusCode).toBe(401);
    const d = await ok("");
    expect(d.range.days).toBe(30);
    expect(d.range.to).toBe(new Date().toISOString().slice(0, 10));
  });

  it("resolves default and previous ranges", () => {
    const now = new Date("2026-03-31T23:00:00Z");
    expect(resolveRange({}, now)).toEqual({ from: "2026-03-02", to: "2026-03-31", days: 30, prevFrom: "2026-01-31", prevTo: "2026-03-01" });
    expect(resolveRange({ from: "2024-02-28", to: "2024-03-01" }, now)).toMatchObject({ days: 3, prevFrom: "2024-02-25", prevTo: "2024-02-27" });
  });
});
