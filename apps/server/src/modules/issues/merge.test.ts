import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId, STATUS_CATEGORIES } from "@tickzy/shared";
import { eq } from "drizzle-orm";
import { schema, withWorkspace, type Tx } from "@tickzy/db";
import { auth, setupTestApp } from "../../test-helpers.ts";
import { recordInboundMessage, type InboundMessage } from "../messages/inbound.ts";
import { runMetricsRollup } from "../analytics/rollup.ts";
import { runSlaChecks } from "../sla/checker.ts";
import { lockCurrentIssue } from "./domain.ts";
import { mergeIssues, turnAfterMerge } from "./merge.ts";

/** T-305b-2c-2 (ADR-055): merging issues, through ingestion and the API against a real database. */
let t: Awaited<ReturnType<typeof setupTestApp>>;
let alice: string; let ws: string; let globex: string;
let n = 0;

const inWs = <T>(fn: (tx: Tx) => Promise<T>) => withWorkspace(t.database.db, { workspaceId: ws }, fn);
const api = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown, user = alice, workspace = ws) =>
  t.app.inject({ method, url, headers: auth(user, workspace), ...(payload ? { payload: payload as object } : {}) });
const q = async (text: string, params: unknown[] = []) => (await t.owner.query(text, params)).rows;
const inbound = (thread: string, body: string, over: Partial<InboundMessage> = {}) => inWs((tx) => recordInboundMessage(tx, ws, {
  channel: "email", threadKey: thread, externalId: `<m${++n}@customer>`, sender: { kind: "email", key: "hank@globex.com", name: "Hank" }, body, ...over,
}));
const lisa = { channel: "slack" as const, sender: { kind: "slack" as const, key: "t0:lisa", name: "Lisa" } };
/** A Slack request of the same account by another person. */
const slack = (thread: string, body: string, over: Partial<InboundMessage> = {}) => inbound(thread, body, { ...lisa, endpointDefaultAccountId: globex, ...over });
const issue = async (ref: string) => (await api("GET", `/v1/issues/${ref}`)).json();
const reply = async (ref: string, body: string, extra: Record<string, unknown> = {}) => (await api("POST", `/v1/issues/${ref}/messages`, { body, visibility: "public", ...extra }));
const patch = async (ref: string, payload: unknown) => { const r = await api("PATCH", `/v1/issues/${ref}`, payload); expect(r.statusCode, r.body).toBe(200); return r.json(); };
const merge = (kept: string, gone: string) => api("POST", `/v1/issues/${kept}/merge`, { issue: gone });
const merged = async (kept: string, gone: string) => { const r = await merge(kept, gone); expect(r.statusCode, r.body).toBe(200); return r.json(); };
const events = async (ref: string) => (await api("GET", `/v1/issues/${ref}/timeline`)).json().data.filter((x: { kind: string }) => x.kind === "event").map((x: { event: unknown }) => x.event);
const texts = async (ref: string) => (await api("GET", `/v1/issues/${ref}/timeline`)).json().data.filter((x: { kind: string }) => x.kind === "message").map((x: { message: { body: { text: string } } }) => x.message.body.text);
const messageIssue = async (id: string) => (await q("SELECT issue_id FROM messages WHERE id = $1", [id]))[0]!.issue_id as string;
const uniq = (p: string) => `${p}-${++n}`;

beforeAll(async () => {
  t = await setupTestApp();
  alice = await t.createUser("alice@example.com");
  ws = (await api("POST", "/v1/workspaces", { name: "Acme", slug: "acme", issue_prefix: "ACME" })).json().id;
  globex = (await api("POST", "/v1/accounts", { name: "Globex", domains: ["globex.com"] })).json().id;
});
afterAll(async () => { await t.teardown(); });

describe("turnAfterMerge", () => {
  it("becomes our turn only when somebody on the merged issue still waits", () => {
    for (const kept of STATUS_CATEGORIES) for (const gone of STATUS_CATEGORIES) {
      expect(turnAfterMerge(kept, gone), `${kept} ← ${gone}`).toBe(kept === "waiting_on_customer" && (gone === "triage" || gone === "waiting_on_us") ? "waiting_on_us" : null);
    }
  });
});

describe("merging issues (FR-3.6, ADR-055)", () => {
  it("both conversations continue on the kept issue; the merged one is closed and points there", async () => {
    const [mail, chat] = [uniq("mail"), uniq("slack")];
    const a = await inbound(mail, "Export fails");
    const b = await slack(chat, "CSV export is broken");
    await api("POST", `/v1/issues/${b.issueId}/messages`, { body: "note on b", visibility: "internal" });
    await reply(a.issueId, "Looking");
    await patch(b.issueId, { priority: "urgent" });
    const [kept, gone] = [await issue(a.issueId), await issue(b.issueId)];
    const res = await merged(kept.key, gone.key);

    // Whose turn: the merged customer was never answered.
    expect(res.issue).toMatchObject({ id: kept.id, title: "Export fails", priority: "normal", channel: "email", requester: { name: "Hank" }, status: { category: "waiting_on_us" }, first_response_at: kept.first_response_at, created_at: kept.created_at, merged_into: null });
    expect(res.issue.version).toBeGreaterThan(kept.version);
    expect(res.merged).toMatchObject({ id: gone.id, key: gone.key, title: "CSV export is broken", priority: "urgent", status: { category: "closed" }, merged_into: { id: kept.id, key: kept.key } });
    expect(await texts(kept.key)).toEqual(["Export fails", "CSV export is broken", "note on b", "Looking"]);
    expect(await texts(gone.key)).toEqual([]);
    const [row] = await q("SELECT last_customer_message_at AS c, last_team_message_at AS t FROM issues WHERE id = $1", [kept.id]);
    expect(row!.c).toEqual((await q("SELECT created_at FROM messages WHERE id = $1", [b.messageId]))[0]!.created_at);
    expect(row!.t.toISOString()).toBe(kept.first_response_at);

    expect(await events(kept.key)).toContainEqual({ type: "issue.merged_from", actor: { type: "user", id: alice }, data: { issue_id: gone.id, key: gone.key, messages: 2 } });
    expect(await events(kept.key)).toContainEqual(expect.objectContaining({ type: "issue.status_changed", actor: { type: "system", id: null }, data: expect.objectContaining({ reason: "merge", to: expect.objectContaining({ category: "waiting_on_us" }) }) }));
    expect(await events(gone.key)).toContainEqual({ type: "issue.merged_into", actor: { type: "user", id: alice }, data: { issue_id: kept.id, key: kept.key, messages: 2 } });
    expect(await q("SELECT 1 FROM outbox WHERE type = 'issue.updated' AND payload->>'issue_id' = $1 AND payload->'fields' ? 'messages'", [kept.id])).toHaveLength(1);

    // Later messages in either thread land on the kept issue, no follow-up is opened.
    const later = await slack(chat, "Any news?");
    expect(later).toMatchObject({ issueId: kept.id, effect: "none" });
    expect((await inbound(mail, "Me too")).issueId).toBe(kept.id);
    // The merged issue takes no more messages; it cannot be merged again.
    for (const visibility of ["public", "internal"]) {
      const r = await api("POST", `/v1/issues/${gone.key}/messages`, { body: "x", visibility });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.message).toContain(`continues on ${kept.key}`);
    }
    expect((await merge(kept.key, gone.key)).statusCode).toBe(409);
  });

  it("a reply goes to the chosen conversation, by default to where the customer wrote last", async () => {
    const [mail, chat] = [uniq("mail"), uniq("slack")];
    const a = await inbound(mail, "First");
    const b = await slack(chat, "Second");
    await merged(a.issueId, b.issueId);
    const conv = async (id: string) => (await q("SELECT conversation_id AS c FROM messages WHERE id = $1", [id]))[0]!.c as string;
    const [ca, cb] = [await conv(a.messageId), await conv(b.messageId)];
    const sent = async (extra = {}) => { const r = await reply(a.issueId, "hi", extra); expect(r.statusCode, r.body).toBe(201); return r.json().conversation_id; };
    expect(await sent()).toBe(cb);
    expect(await sent({ conversation_id: ca })).toBe(ca);
    expect(await sent()).toBe(cb); // our own message in the other thread does not change it
    await inbound(mail, "Out of office", { automated: true });
    expect(await sent()).toBe(cb); // nor does an auto-reply
    const again = await inbound(mail, "Hank again");
    expect(await sent()).toBe(ca);
    await q("UPDATE messages SET deleted_at = now(), body_text = '' WHERE id = $1", [again.messageId]);
    expect(await sent()).toBe(cb); // a message the customer deleted is not shown, so it cannot decide either
    const timeline = (await api("GET", `/v1/issues/${a.issueId}/timeline`)).json().data;
    expect(new Set(timeline.filter((x: { kind: string }) => x.kind === "message").map((x: { message: { conversation_id: string } }) => x.message.conversation_id))).toEqual(new Set([ca, cb]));
    // Another issue's conversation is refused.
    const c = await inbound(uniq("mail"), "Unrelated");
    expect((await reply(a.issueId, "leak?", { conversation_id: await conv(c.messageId) })).statusCode).toBe(422);
    expect((await reply(a.issueId, "leak?", { conversation_id: "cnv_NOPE" })).statusCode).toBe(422);
  });

  it("an issue written in Tickzy takes over the customer's conversation, account and requester", async () => {
    const mine = (await api("POST", "/v1/issues", { title: "Tracking the export bug" })).json();
    const a = await inbound(uniq("mail"), "Export fails");
    const res = await merged(mine.key, a.issueId);
    expect(res.issue).toMatchObject({ title: "Tracking the export bug", channel: "ui", account: { id: globex }, requester: { name: "Hank" } });
    expect(await events(mine.key)).toContainEqual(expect.objectContaining({ type: "issue.updated", data: { changes: { account_id: { from: null, to: globex } } } }));
    // A note written on the internal issue never decides where a reply goes.
    const conv = (await q("SELECT conversation_id AS c FROM messages WHERE id = $1", [a.messageId]))[0]!.c;
    const other = (await api("POST", "/v1/issues", { title: "Another internal one" })).json();
    await api("POST", `/v1/issues/${other.key}/messages`, { body: "internal idea", visibility: "internal" });
    await merged(mine.key, other.key);
    expect((await reply(mine.key, "Fixed")).json().conversation_id).toBe(conv);
  });

  it("without any customer message, a public reply's conversation comes before a later note's", async () => {
    const [a, b] = [(await api("POST", "/v1/issues", { title: "One" })).json().id, (await api("POST", "/v1/issues", { title: "Two" })).json().id];
    const conv = (await reply(a, "Public")).json().conversation_id;
    expect((await api("POST", `/v1/issues/${b}/messages`, { body: "Later note", visibility: "internal" })).json().conversation_id).not.toBe(conv);
    await merged(a, b);
    expect((await reply(a, "Next")).json().conversation_id).toBe(conv);
  });

  it("refuses closed, ignored and other accounts' issues, itself, unknown refs, viewers and other workspaces — changing nothing", async () => {
    const a = (await inbound(uniq("mail"), "A")).issueId;
    const b = (await inbound(uniq("mail"), "B")).issueId;
    const code = async (kept: string, gone: string) => (await merge(kept, gone)).statusCode;
    expect(await code(a, a)).toBe(422);
    expect(await code(a, "ACME-99999")).toBe(422);
    expect(await code(a, newId("issue"))).toBe(422);
    expect(await code("ACME-99999", a)).toBe(404);
    expect((await api("POST", `/v1/issues/${a}/merge`, {})).statusCode).toBe(422);
    const initech = (await api("POST", "/v1/accounts", { name: "Initech" })).json().id;
    await patch(b, { account_id: initech });
    const across = await merge(a, b);
    expect(across.statusCode).toBe(409);
    expect(across.json().error.message).toContain("different accounts");
    await patch(b, { account_id: globex });
    const c = (await inbound(uniq("mail"), "C")).issueId;
    for (const status of ["ignored", "resolved", "closed"]) {
      await patch(c, { status });
      expect(await code(c, a), `into ${status}`).toBe(409);
      if (status !== "resolved") expect(await code(a, c), `${status} away`).toBe(409);
    }
    const viewer = await t.createUser("viewer@example.com");
    await q("INSERT INTO memberships (id, workspace_id, user_id, role, status) VALUES ($1, $2, $3, 'viewer', 'active')", [newId("membership"), ws, viewer]);
    expect((await api("POST", `/v1/issues/${a}/merge`, { issue: b }, viewer)).statusCode).toBe(403);
    const bob = await t.createUser("bob@example.com");
    const other = (await api("POST", "/v1/workspaces", { name: "other", slug: "other", issue_prefix: "OTH" }, bob)).json().id;
    const theirs = (await api("POST", "/v1/issues", { title: "Theirs" }, bob, other)).json();
    expect((await api("POST", `/v1/issues/${a}/merge`, { issue: b }, bob, other)).statusCode).toBe(404);
    expect((await api("POST", `/v1/issues/${theirs.id}/merge`, { issue: b }, bob, other)).statusCode).toBe(422);
    expect(await code(a, theirs.id)).toBe(422);
    expect((await issue(a)).status.category).toBe("triage");
    expect((await issue(b))).toMatchObject({ status: { category: "triage" }, merged_into: null });
    expect(await q("SELECT 1 FROM issue_events WHERE issue_id = ANY($1) AND type LIKE 'issue.merged%'", [[a, b, c]])).toHaveLength(0);
    // The database itself refuses a merged issue that is not closed, or one merged into itself.
    await expect(q("UPDATE issues SET merged_into_issue_id = $2 WHERE id = $1", [a, b])).rejects.toThrow(/issues_merged_is_closed/);
    await expect(q("UPDATE issues SET merged_into_issue_id = id WHERE id = $1", [c])).rejects.toThrow(/issues_merged_is_closed/);
  });

  it("a merged issue can go on to be merged: threads and notes follow the whole chain", async () => {
    const [ta, tb, tc] = [uniq("mail"), uniq("mail"), uniq("mail")];
    const [a, b, c] = [await inbound(ta, "A"), await inbound(tb, "B"), await inbound(tc, "C")];
    await patch(a.issueId, { status: "resolved" });
    await merged(b.issueId, a.issueId); // a resolved one can be merged away
    await merged(c.issueId, b.issueId);
    expect(await texts(c.issueId)).toEqual(["A", "B", "C"]);
    for (const thread of [ta, tb, tc]) expect((await inbound(thread, "more")).issueId).toBe(c.issueId);
    expect((await reply(a.issueId, "x")).json().error.message).toContain((await issue(c.issueId)).key); // names the last one
  });

  it("a customer message, a reply and a second merge arriving during the merge wait, then see its result", async () => {
    const [ta, tb] = [uniq("mail"), uniq("mail")];
    const [a, b] = [await inbound(ta, "Kept"), await inbound(tb, "Goes")];
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let done!: () => void;
    const didMerge = new Promise<void>((r) => (done = r));
    const merging = inWs(async (tx) => { await mergeIssues(tx, ws, { type: "user", id: alice }, a.issueId, b.issueId, "ACME"); done(); await hold; });
    await didMerge;
    const settled: string[] = [];
    const watch = <T>(name: string, p: PromiseLike<T>) => Promise.resolve(p).then((r) => { settled.push(name); return r; });
    const message = watch("message", inbound(tb, "Right now"));
    const answer = watch("answer", reply(b.issueId, "Too late"));
    const reverse = watch("reverse", merge(b.issueId, a.issueId));
    await new Promise((r) => setTimeout(r, 300));
    expect(settled).toEqual([]);
    release();
    await merging;
    const m = await message;
    expect(m).toMatchObject({ issueId: a.issueId, effect: "none" });
    expect(await messageIssue(m.messageId)).toBe(a.issueId);
    expect((await answer).statusCode).toBe(409);
    expect((await reverse).statusCode).toBe(409);
    expect(await texts(b.issueId)).toEqual([]);
  });

  it("a Slack reply that already holds its parent message finishes first: no deadlock", async () => {
    const [a, b] = [await inbound(uniq("mail"), "Kept"), await slack(uniq("slack"), "Goes")];
    let merging!: Promise<{ statusCode: number }>;
    await inWs(async (tx) => {
      await tx.select().from(schema.messages).where(eq(schema.messages.id, b.messageId)).for("share"); // as parentConversation does
      merging = Promise.resolve(merge(a.issueId, b.issueId));
      await new Promise((r) => setTimeout(r, 300));
      expect((await lockCurrentIssue(tx, b.issueId)).id).toBe(b.issueId);
    });
    expect((await merging).statusCode).toBe(200);
  });
});

describe("SLA clocks and metrics after a merge", () => {
  const timers = (id: string) => q("SELECT id, metric, state, started_at, due_at, warn_at, target_ms::int AS target_ms, finished_at FROM sla_targets WHERE issue_id = $1 ORDER BY created_at, id", [id]);
  const open = async (id: string, metric: string) => (await timers(id)).filter((x) => x.metric === metric && (x.state === "running" || x.state === "paused"));
  beforeAll(async () => {
    const res = await api("POST", "/v1/sla/policies", { name: "All", targets: { first_response: { minutes: 60 }, next_response: { minutes: 30 }, resolution: { minutes: 600 } }, pause_resolution_in: ["waiting_on_customer"] });
    expect(res.statusCode, res.body).toBe(201);
  });
  /** Moves an issue's clocks into the past (as if everything had happened `min` minutes earlier). */
  const age = async (id: string, min: number) => {
    await q("UPDATE sla_targets SET started_at = started_at - make_interval(mins => $2), resumed_at = resumed_at - make_interval(mins => $2), due_at = due_at - make_interval(mins => $2), warn_at = warn_at - make_interval(mins => $2) WHERE issue_id = $1", [id, min]);
    await q("UPDATE issues SET created_at = created_at - make_interval(mins => $2) WHERE id = $1", [id, min]);
  };

  it("the earlier deadline wins, as next response when the kept issue was answered before; the reply then meets it", async () => {
    const [a, b] = [await inbound(uniq("mail"), "Kept"), await inbound(uniq("mail"), "Waiting for 20 minutes")];
    await reply(a.issueId, "Answered");
    await age(b.issueId, 20);
    const [wait] = await open(b.issueId, "first_response");
    const [resolution] = await open(b.issueId, "resolution");
    expect((await open(a.issueId, "resolution"))[0]!.state).toBe("paused");
    const res = await merged(a.issueId, b.issueId);
    // The clock moved: same row, start, target and deadline — counted as next response here.
    expect(await open(a.issueId, "next_response")).toEqual([{ ...wait, metric: "next_response" }]);
    // Both resolutions ran; the merged issue's is due earlier.
    expect(await open(a.issueId, "resolution")).toEqual([resolution]);
    expect((await timers(a.issueId)).filter((x) => x.metric === "resolution").map((x) => x.state)).toEqual(["canceled", "running"]);
    expect(await timers(b.issueId)).toEqual([]);
    expect(res.issue.sla.find((s: { metric: string }) => s.metric === "next_response")).toMatchObject({ state: "running", due_at: wait!.due_at.toISOString() });
    await reply(a.issueId, "Both answered");
    expect((await timers(a.issueId)).find((x) => x.id === wait!.id)).toMatchObject({ state: "achieved" });
    expect(await open(a.issueId, "next_response")).toEqual([]);
  });

  it("the kept issue's own earlier clock stays; the merged issue's are canceled there", async () => {
    const [a, b] = [await inbound(uniq("mail"), "Kept, older"), await inbound(uniq("mail"), "Newer")];
    await age(a.issueId, 20);
    const before = await timers(a.issueId);
    await merged(a.issueId, b.issueId);
    expect(await timers(a.issueId)).toEqual(before);
    expect((await timers(b.issueId)).map((x) => [x.metric, x.state]).sort()).toEqual([["first_response", "canceled"], ["resolution", "canceled"]]);
  });

  it("a missed response stays visible: the breach moves with the customer, and is announced on the kept issue only once", async () => {
    const [a, b] = [await inbound(uniq("mail"), "Kept"), await inbound(uniq("mail"), "Forgotten")];
    await age(b.issueId, 90);
    const [late] = await open(b.issueId, "first_response"); // overdue, the checker has not run yet
    await merged(a.issueId, b.issueId);
    await runSlaChecks(t.database.db);
    await runSlaChecks(t.database.db);
    expect(await q("SELECT issue_id FROM issue_events WHERE type = 'sla.breached' AND data->>'target_id' = $1", [late!.id])).toEqual([{ issue_id: a.issueId }]);
    const breaching = async () => (await api("GET", "/v1/issues?sla=breaching")).json().data.map((i: { id: string }) => i.id);
    expect(await breaching()).toContain(a.issueId);

    // Already breached before the merge: same result.
    const c = await inbound(uniq("mail"), "Third");
    await merged(c.issueId, a.issueId);
    expect((await timers(c.issueId)).find((x) => x.id === late!.id)).toMatchObject({ state: "breached", metric: "first_response" });
    expect(await breaching()).toContain(c.issueId);
    await reply(c.issueId, "Sorry");
    expect(await breaching()).not.toContain(c.issueId);
  });

  it("merged issues are one issue in the metrics; SLA results they already had still count", async () => {
    const drain = async () => { for (;;) { const r = await runMetricsRollup(t.database.db); expect(r.failed).toBe(0); if (!r.days) return; } };
    const numbers = async () => { await drain(); return (await api("GET", "/v1/analytics/overview")).json(); };
    const stats = async () => (await api("GET", "/v1/issues/stats")).json().kpis;
    const a = await inbound(uniq("mail"), "Kept");
    await reply(a.issueId, "Answer");
    const [before, statsBefore] = [await numbers(), await stats()];
    const b = await slack(uniq("slack"), "Same thing");
    await reply(b.issueId, "Answer");
    await patch(b.issueId, { status: "resolved" });
    const between = await numbers();
    expect(between.current).toMatchObject({ created: before.current.created + 1, first_responses: before.current.first_responses + 1, resolved: before.current.resolved + 1 });
    expect(between.current.sla.met).toBe(before.current.sla.met + 2);
    await merged(a.issueId, b.issueId);
    const after = await numbers();
    expect(after.freshness.pending_days).toBe(0);
    expect(after.current).toMatchObject({ created: before.current.created, first_responses: before.current.first_responses, resolved: before.current.resolved });
    expect(after.current.sla).toMatchObject({ met: between.current.sla.met, missed: between.current.sla.missed });
    expect(await stats()).toMatchObject({ new_today: statsBefore.new_today, resolved_7d: statsBefore.resolved_7d });
    // The policy preview replays conversations: a merged issue has none.
    const preview = (await api("POST", "/v1/sla/policies/preview", { policy: { name: "Draft", targets: { first_response: { minutes: 5 } } } })).json();
    const ids = preview.data.map((i: { id: string }) => i.id);
    expect(ids).toContain(a.issueId);
    expect(ids).not.toContain(b.issueId);
  });

  it("taking over the account can change the policy: its targets decide which clocks go on", async () => {
    const umbrella = (await api("POST", "/v1/accounts", { name: "Umbrella", domains: ["umbrella.com"] })).json().id;
    const only = await api("POST", "/v1/sla/policies", { name: "Umbrella", conditions: { account_ids: [umbrella] }, targets: { resolution: { minutes: 600 } } });
    expect(only.statusCode, only.body).toBe(201);
    await q("UPDATE sla_policies SET position = CASE WHEN id = $1 THEN 0 ELSE position + 1 END", [only.json().id]);
    const a = (await api("POST", "/v1/issues", { title: "No account yet" })).json().id;
    expect(await open(a, "first_response")).toHaveLength(1);
    const b = await inbound(uniq("mail"), "From Umbrella", { sender: { kind: "email", key: "wesker@umbrella.com", name: "Wesker" } });
    await merged(a, b.issueId);
    expect((await q("SELECT sla_policy_id AS p FROM issues WHERE id = $1", [a]))[0]!.p).toBe(only.json().id);
    expect(await open(a, "first_response")).toEqual([]);
    expect(await open(a, "resolution")).toHaveLength(1);
  });

  it("no SLA policy on the kept issue: nothing moves, the merged issue's clocks end", async () => {
    const a = await inbound(uniq("mail"), "Kept");
    const b = await inbound(uniq("mail"), "Goes");
    await q("DELETE FROM sla_targets WHERE issue_id = $1", [a.issueId]);
    await q("UPDATE issues SET sla_policy_id = NULL WHERE id = $1", [a.issueId]);
    await merged(a.issueId, b.issueId);
    expect(await timers(a.issueId)).toEqual([]);
    expect((await timers(b.issueId)).every((x) => x.state === "canceled")).toBe(true);
  });
});
