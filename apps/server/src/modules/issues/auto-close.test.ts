import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { newId } from "@tickzy/shared";
import { schema, withWorkspace } from "@tickzy/db";
import { auth, setupTestApp } from "../../test-helpers.ts";
import { applyMessageToIssue, changeStatus } from "./domain.ts";
import { AUTO_CLOSE_AFTER_DAYS, runAutoClose } from "./auto-close.ts";

/** Built-in auto-close of resolved issues (T-404b, FR-6 MVP, ADR-050). */
let t: Awaited<ReturnType<typeof setupTestApp>>;
let alice: string; let olga: string;
let ws: string; let otherWs: string;
const DAY = 86_400_000;
const WEEK = AUTO_CLOSE_AFTER_DAYS * DAY;
const inWs = <T>(fn: (tx: Parameters<Parameters<typeof withWorkspace>[2]>[0]) => Promise<T>, w = ws) => withWorkspace(t.database.db, { workspaceId: w }, fn);
const user = () => ({ type: "user" as const, id: alice });
const newIssue = async (w = ws, u = alice) => {
  const res = await t.app.inject({ method: "POST", url: "/v1/issues", headers: auth(u, w), payload: { title: "Export fails" } });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; key: string };
};
const row = async (id: string, w = ws) => (await inWs((tx) => tx.select().from(schema.issues).where(eq(schema.issues.id, id)), w))[0]!;
const setStatus = (id: string, category: "resolved" | "waiting_on_us" | "ignored" | "closed", at: number, w = ws) =>
  inWs((tx) => changeStatus(tx, w, user(), id, { category }, { now: new Date(at) }), w);
const closeEvents = (id: string, w = ws) => inWs((tx) => tx.select().from(schema.issueEvents)
  .where(and(eq(schema.issueEvents.issueId, id), eq(schema.issueEvents.type, "issue.status_changed"), sql`${schema.issueEvents.data} #>> '{to,category}' = 'closed'`)), w);

beforeAll(async () => {
  t = await setupTestApp();
  alice = await t.createUser("alice@example.com");
  olga = await t.createUser("olga@example.com");
  ws = (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: "acme", slug: "acme", issue_prefix: "ACME" } })).json().id;
  otherWs = (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(olga), payload: { name: "other", slug: "other", issue_prefix: "OTH" } })).json().id;
});
afterAll(async () => { await t.teardown(); });

describe("auto-close", () => {
  it("closes an issue exactly 7 days after it was resolved, as the system, through the normal status change", async () => {
    const issue = await newIssue();
    const t0 = Date.now() + DAY;
    await setStatus(issue.id, "resolved", t0);
    const before = await row(issue.id);
    expect(await runAutoClose(t.database.db, new Date(t0 + WEEK - 1))).toEqual({ closed: 0, failed: 0 });
    expect((await row(issue.id)).statusCategory).toBe("resolved");

    const at = new Date(t0 + WEEK);
    expect(await runAutoClose(t.database.db, at)).toEqual({ closed: 1, failed: 0 });
    const after = await row(issue.id);
    const [closedStatus] = await inWs((tx) => tx.select().from(schema.statuses).where(and(eq(schema.statuses.category, "closed"), eq(schema.statuses.isDefault, true))));
    expect(after).toMatchObject({ statusCategory: "closed", statusId: closedStatus!.id, closedAt: at, resolvedAt: new Date(t0), version: before.version + 1, updatedAt: at });
    const [ev] = await closeEvents(issue.id);
    expect(ev).toMatchObject({ actorType: "system", actorId: null });
    expect(ev!.data).toMatchObject({ from: { category: "resolved" }, to: { category: "closed" }, reason: "auto_close", automation: "auto_close" });
    const outbox = await inWs((tx) => tx.select().from(schema.outbox).where(sql`${schema.outbox.type} = 'issue.updated' AND ${schema.outbox.payload} ->> 'issue_id' = ${issue.id}`));
    expect(outbox.length).toBeGreaterThanOrEqual(2); // resolve + close

    // The timeline API shows the system's change; a second run does nothing.
    const tl = (await t.app.inject({ url: `/v1/issues/${issue.key}/timeline`, headers: auth(alice, ws) })).json().data as { kind: string; event?: { type: string; actor: { type: string }; data: Record<string, unknown> } }[];
    expect(tl.filter((e) => e.event?.type === "issue.status_changed").at(-1)?.event).toMatchObject({ actor: { type: "system" }, data: { automation: "auto_close" } });
    expect(await runAutoClose(t.database.db, new Date(t0 + 2 * WEEK))).toEqual({ closed: 0, failed: 0 });
    expect(await closeEvents(issue.id)).toHaveLength(1);

    // A customer writing on the closed issue opens a follow-up (FR-3.1), as for a manual close.
    const { outcome } = await inWs((tx) => applyMessageToIssue(tx, ws, issue.id, "customer_public", newId("message"), new Date(t0 + WEEK + DAY)));
    expect(outcome.action).toBe("new_issue");
  });

  it("leaves alone issues that are not resolved, were reopened, or were resolved again later; custom resolved statuses count", async () => {
    const t0 = Date.now() + 30 * DAY;
    const open = await newIssue();
    await setStatus(open.id, "waiting_on_us", t0);
    const ignored = await newIssue();
    await setStatus(ignored.id, "ignored", t0);
    const reopened = await newIssue();
    await setStatus(reopened.id, "resolved", t0);
    await inWs((tx) => applyMessageToIssue(tx, ws, reopened.id, "customer_public", newId("message"), new Date(t0 + DAY))); // → waiting on us
    const reResolved = await newIssue();
    await setStatus(reResolved.id, "resolved", t0);
    await setStatus(reResolved.id, "waiting_on_us", t0 + DAY);
    await setStatus(reResolved.id, "resolved", t0 + 3 * DAY); // the clock restarts here
    const custom = await newIssue();
    const customStatus = newId("status");
    await inWs((tx) => tx.insert(schema.statuses).values({ id: customStatus, workspaceId: ws, name: "Shipped", category: "resolved", position: 9 }));
    await inWs((tx) => changeStatus(tx, ws, user(), custom.id, { statusId: customStatus }, { now: new Date(t0) }));
    const closedByHand = await newIssue();
    await setStatus(closedByHand.id, "closed", t0);

    expect(await runAutoClose(t.database.db, new Date(t0 + WEEK + DAY))).toEqual({ closed: 1, failed: 0 });
    expect((await row(custom.id)).statusCategory).toBe("closed");
    expect((await row(open.id)).statusCategory).toBe("waiting_on_us");
    expect((await row(ignored.id)).statusCategory).toBe("ignored");
    expect((await row(reopened.id)).statusCategory).toBe("waiting_on_us");
    expect((await row(reResolved.id)).statusCategory).toBe("resolved");
    expect(await closeEvents(closedByHand.id)).toHaveLength(1); // only the manual close

    expect(await runAutoClose(t.database.db, new Date(t0 + 3 * DAY + WEEK))).toEqual({ closed: 1, failed: 0 });
    expect((await row(reResolved.id)).statusCategory).toBe("closed");
  });

  it("works across workspaces with ids only from the cross-tenant lookup, in batches", async () => {
    const t0 = Date.now() + 60 * DAY;
    const ours = await Promise.all([newIssue(), newIssue(), newIssue()]);
    const theirs = await newIssue(otherWs, olga);
    for (const i of ours) await setStatus(i.id, "resolved", t0);
    await setStatus(theirs.id, "resolved", t0, otherWs);
    const due = await t.database.db.execute(sql`SELECT * FROM issues_auto_close_due(${new Date(t0).toISOString()}::timestamptz, 10)`);
    expect(Object.keys(due.rows[0]!).sort()).toEqual(["issue_id", "workspace_id"]);
    expect(due.rows).toHaveLength(4);
    expect(await runAutoClose(t.database.db, new Date(t0 + WEEK), { limit: 2 })).toEqual({ closed: 2, failed: 0 });
    expect(await runAutoClose(t.database.db, new Date(t0 + WEEK), { limit: 2 })).toEqual({ closed: 2, failed: 0 });
    expect((await row(theirs.id, otherWs)).statusCategory).toBe("closed");
    // The other workspace's issue is not visible from ours (tenant isolation unchanged).
    expect(await inWs((tx) => tx.select().from(schema.issues).where(eq(schema.issues.id, theirs.id)))).toHaveLength(0);
  });

  it("concurrent runs close each issue once", async () => {
    const t0 = Date.now() + 90 * DAY;
    const issues = await Promise.all([newIssue(), newIssue(), newIssue()]);
    for (const i of issues) await setStatus(i.id, "resolved", t0);
    const at = new Date(t0 + WEEK);
    const runs = await Promise.all([runAutoClose(t.database.db, at), runAutoClose(t.database.db, at), runAutoClose(t.database.db, at)]);
    expect(runs.reduce((n, r) => n + r.closed, 0)).toBe(3);
    for (const i of issues) expect(await closeEvents(i.id)).toHaveLength(1);
  });

  it("does not close an issue the customer reopened while the job was waiting for it", async () => {
    const t0 = Date.now() + 120 * DAY;
    const issue = await newIssue();
    await setStatus(issue.id, "resolved", t0);
    let run: Promise<{ closed: number; failed: number }> | undefined;
    await inWs(async (tx) => {
      await tx.select().from(schema.issues).where(eq(schema.issues.id, issue.id)).for("update");
      run = runAutoClose(t.database.db, new Date(t0 + WEEK)); // finds the issue, then waits for our lock
      await new Promise((r) => setTimeout(r, 300));
      await applyMessageToIssue(tx, ws, issue.id, "customer_public", newId("message"), new Date(t0 + WEEK));
    });
    expect(await run!).toEqual({ closed: 0, failed: 0 });
    expect((await row(issue.id)).statusCategory).toBe("waiting_on_us");
    expect(await closeEvents(issue.id)).toHaveLength(0);
  });

  it("does not close an issue that was reopened and resolved again while the job was waiting for it (the clock restarted)", async () => {
    const t0 = Date.now() + 150 * DAY;
    const issue = await newIssue();
    await setStatus(issue.id, "resolved", t0);
    let run: Promise<{ closed: number; failed: number }> | undefined;
    await inWs(async (tx) => {
      await tx.select().from(schema.issues).where(eq(schema.issues.id, issue.id)).for("update");
      run = runAutoClose(t.database.db, new Date(t0 + WEEK));
      await new Promise((r) => setTimeout(r, 300));
      await applyMessageToIssue(tx, ws, issue.id, "customer_public", newId("message"), new Date(t0 + WEEK - DAY));
      await changeStatus(tx, ws, user(), issue.id, { category: "resolved" }, { now: new Date(t0 + WEEK - 1) });
    });
    expect(await run!).toEqual({ closed: 0, failed: 0 });
    expect(await row(issue.id)).toMatchObject({ statusCategory: "resolved", resolvedAt: new Date(t0 + WEEK - 1) });
  });

  it("the lookup is not callable by roles other than the app role", async () => {
    const res = await t.owner.query(`SELECT has_function_privilege('public', 'issues_auto_close_due(timestamptz, integer)', 'EXECUTE') AS p`);
    expect(res.rows[0].p).toBe(false);
  });
});
