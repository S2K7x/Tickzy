import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId } from "@tickzy/shared";
import { breachOutstanding, slaUrgency } from "@tickzy/shared/sla";
import { withWorkspace } from "@tickzy/db";
import { auth, setupTestApp } from "../../test-helpers.ts";
import { applyMessageToIssue, changeStatus } from "../issues/domain.ts";
import { runSlaChecks } from "./checker.ts";

// T-402b-1: the Breaching view, the SLA-due sort and the Breaching count, against real timers and the real checker.
let t: Awaited<ReturnType<typeof setupTestApp>>;
let alice: string;
let ws: string;
let otherWs: string;
const M = 60_000;
type Sla = { metric: "first_response" | "next_response" | "follow_up" | "resolution"; state: "running" | "paused" | "achieved" | "breached" | "canceled"; due_at: string | null; warned: boolean };
type IssueJson = { id: string; title: string; updated_at: string; first_response_at: string | null; status: { category: "triage" | "waiting_on_us" | "waiting_on_customer" | "blocked" | "resolved" | "closed" | "ignored" }; sla: Sla[] };
const api = (method: "GET" | "POST", url: string, payload?: unknown, w = ws) =>
  t.app.inject({ method, url, headers: auth(alice, w), ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
const inWs = <T>(fn: (tx: Parameters<Parameters<typeof withWorkspace>[2]>[0]) => Promise<T>, w = ws) => withWorkspace(t.database.db, { workspaceId: w }, fn);
const create = async (title: string, priority: string, w = ws) => {
  const res = await api("POST", "/v1/issues", { title, priority }, w);
  expect(res.statusCode).toBe(201);
  return res.json() as IssueJson;
};
const titles = (list: IssueJson[]) => list.map((i) => i.title).sort();
async function listAll(query: string, limit = 2, w = ws): Promise<IssueJson[]> {
  const out: IssueJson[] = [];
  let cursor: string | null = null;
  do {
    const res = await api("GET", `/v1/issues?${query}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, undefined, w);
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: IssueJson[]; next_cursor: string | null };
    out.push(...body.data);
    cursor = body.next_cursor;
  } while (cursor);
  return out;
}

beforeAll(async () => {
  t = await setupTestApp();
  alice = await t.createUser("alice@example.com");
  const mk = async (slug: string, prefix: string) => (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: slug, slug, issue_prefix: prefix } })).json().id as string;
  ws = await mk("acme", "ACME");
  otherWs = await mk("other", "OTH");
  // Round the clock (no schedule): urgent answers in 10 min, high in 30 min (warning at 24), the rest in 10 h.
  for (const w of [ws, otherWs]) {
    expect((await api("POST", "/v1/sla/policies", { name: "Urgent", conditions: { priority: ["urgent"] }, targets: { first_response: { minutes: 10 }, next_response: { minutes: 10 }, resolution: { minutes: 6000 } } }, w)).statusCode).toBe(201);
    expect((await api("POST", "/v1/sla/policies", { name: "High", conditions: { priority: ["high"] }, targets: { first_response: { minutes: 30 }, resolution: { minutes: 6000 } } }, w)).statusCode).toBe(201);
    expect((await api("POST", "/v1/sla/policies", { name: "Default", conditions: { priority: ["normal"] }, targets: { first_response: { minutes: 600 } } }, w)).statusCode).toBe(201);
  }
});
afterAll(async () => { await t.teardown(); });

describe("Breaching view and SLA-due sort", () => {
  it("lists open issues at risk or with an outstanding breach; the count and saved views agree", async () => {
    const start = Date.now();
    await create("Urgent, unanswered", "urgent");
    const answeredLate = await create("Urgent, answered late", "urgent");
    const answered = await create("Urgent, answered in time", "urgent");
    const warned = await create("High, warned", "high");
    await create("Normal, calm", "normal");
    await create("Low, no policy", "low");
    const resolved = await create("Urgent, resolved", "urgent");
    const foreign = await create("Other workspace, unanswered", "urgent", otherWs);

    // The team answers one urgent issue in time; then the checker runs 25 minutes later.
    await inWs((tx) => applyMessageToIssue(tx, ws, answered.id, "team_public", newId("message"), new Date(start + 2 * M)));
    const checks = await runSlaChecks(t.database.db, new Date(start + 25 * M));
    expect(checks.breached).toBe(3 + 1); // three unanswered urgent first responses here, one in the other workspace
    expect(checks.warned).toBe(1);
    // After the breach, one late answer (history now: first response happened, waiting on customer); one issue is resolved.
    await inWs((tx) => applyMessageToIssue(tx, ws, answeredLate.id, "team_public", newId("message"), new Date(start + 26 * M)));
    await inWs((tx) => changeStatus(tx, ws, { type: "user", id: alice }, resolved.id, { category: "resolved" }));

    const view = await listAll("status=triage,waiting_on_us,waiting_on_customer,blocked&sla=breaching");
    expect(titles(view)).toEqual(["High, warned", "Urgent, unanswered"]);
    expect(view.find((i) => i.id === warned.id)!.sla.find((s) => s.metric === "first_response")).toMatchObject({ state: "running", warned: true });

    // The web's pill logic (shared) agrees with the server's filter on every issue.
    const all = await listAll("status=triage,waiting_on_us,waiting_on_customer,blocked,resolved");
    for (const i of all) {
      const urgency = slaUrgency(i.sla, { status: i.status.category, firstResponseAt: i.first_response_at }, Date.now());
      expect([i.title, urgency?.level === "breached" || urgency?.level === "at_risk"]).toEqual([i.title, view.some((v) => v.id === i.id)]);
    }
    expect(breachOutstanding("first_response", { status: "waiting_on_customer", firstResponseAt: new Date() })).toBe(false);

    const stats = (await api("GET", "/v1/issues/stats")).json() as { counts: { breaching: number } };
    expect(stats.counts.breaching).toBe(2);
    expect(((await api("GET", "/v1/issues/stats", undefined, otherWs)).json() as { counts: { breaching: number } }).counts.breaching).toBe(1);
    const saved = await api("POST", "/v1/views", { name: "Breaching urgent", base: "breaching", filters: { priority: "urgent" }, sort: "sla" });
    expect(saved.statusCode).toBe(201);
    expect(saved.json()).toMatchObject({ base: "breaching", sort: "sla", count: 1 });

    // Tenant isolation: the other workspace's breach is not ours, and ours is not theirs.
    expect(view.some((i) => i.id === foreign.id)).toBe(false);
    expect(titles(await listAll("sla=breaching", 50, otherWs))).toEqual(["Other workspace, unanswered"]);
  });

  it("sorts by the running deadline due first, then issues without one by last update, across pages", async () => {
    const list = await listAll("status=triage,waiting_on_us,waiting_on_customer,blocked,resolved&sort=sla", 2);
    const nextDue = (i: IssueJson) => Math.min(...i.sla.filter((s) => s.state === "running" && s.due_at).map((s) => Date.parse(s.due_at!)));
    const expected = [...list].sort((a, b) => (nextDue(a) - nextDue(b)) || (Date.parse(b.updated_at) - Date.parse(a.updated_at)) || (a.id < b.id ? 1 : -1));
    expect(list.map((i) => i.title)).toEqual(expected.map((i) => i.title));
    expect(new Set(list.map((i) => i.id)).size).toBe(list.length); // keyset: no repeats across pages
    expect(list).toHaveLength(7);
    expect(list[0]!.title).toBe("High, warned"); // due 30 minutes after creation — the earliest running deadline
    expect(list.at(-1)!.sla.every((s) => s.state !== "running")).toBe(true);
    expect((await api("GET", "/v1/issues?sort=sla&cursor=bad")).statusCode).toBe(422);
  });

  it("saved views reject unknown bases and sorts", async () => {
    expect((await api("POST", "/v1/views", { name: "Nope", base: "late", sort: "sla" })).statusCode).toBe(422);
    expect((await api("POST", "/v1/views", { name: "Nope", base: "breaching", sort: "due" })).statusCode).toBe(422);
    expect(((await api("GET", "/v1/views")).json() as { data: unknown[] }).data).toHaveLength(1);
  });
});
