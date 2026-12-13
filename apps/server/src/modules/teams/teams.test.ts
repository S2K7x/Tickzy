import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { newId } from "@tickzy/shared";
import { schema, withWorkspace } from "@tickzy/db";
import { auth, setupTestApp } from "../../test-helpers.ts";

/** Teams and round-robin assignment (T-404a, FR-3.4, ADR-050). */
let t: Awaited<ReturnType<typeof setupTestApp>>;
let alice: string; let bob: string; let cara: string; let vera: string; let dan: string; let olga: string;
let ws: string; let otherWs: string;
const m: Record<string, string> = {};   // membership ids by name
const H = (u = alice, w = ws) => auth(u, w);
type Team = { id: string; name: string; assignment_strategy: string; member_ids: string[] };
const teams = async (u = alice, w = ws) => (await t.app.inject({ url: "/v1/teams", headers: H(u, w) })).json().data as Team[];
const mkTeam = (payload: Record<string, unknown>, u = alice) => t.app.inject({ method: "POST", url: "/v1/teams", headers: H(u), payload });
const patchTeam = (id: string, payload: Record<string, unknown>, u = alice) => t.app.inject({ method: "PATCH", url: `/v1/teams/${id}`, headers: H(u), payload });
const mkIssue = async (payload: Record<string, unknown>) => {
  const res = await t.app.inject({ method: "POST", url: "/v1/issues", headers: H(), payload: { title: "Help", ...payload } });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; key: string; assignee: { membership_id: string } | null; team_id: string | null };
};
const patchIssue = async (ref: string, payload: Record<string, unknown>) => {
  const res = await t.app.inject({ method: "PATCH", url: `/v1/issues/${ref}`, headers: H(), payload });
  expect(res.statusCode).toBe(200);
  return res.json() as { assignee: { membership_id: string } | null; team_id: string | null };
};
const assigneeOf = (i: { assignee: { membership_id: string } | null }) => i.assignee?.membership_id ?? null;

beforeAll(async () => {
  t = await setupTestApp();
  [alice, bob, cara, vera, dan, olga] = await Promise.all(["alice", "bob", "cara", "vera", "dan", "olga"].map((n) => t.createUser(`${n}@example.com`))) as [string, string, string, string, string, string];
  ws = (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: "acme", slug: "acme", issue_prefix: "ACME" } })).json().id;
  otherWs = (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(olga), payload: { name: "other", slug: "other", issue_prefix: "OTH" } })).json().id;
  await withWorkspace(t.database.db, { workspaceId: ws }, async (tx) => {
    // Ids are generated in this order, so the rotation order (by membership id) is bob → cara → dan.
    for (const [name, userId, role] of [["bob", bob, "agent"], ["cara", cara, "agent"], ["dan", dan, "admin"], ["vera", vera, "viewer"]] as const) {
      m[name] = newId("membership");
      await tx.insert(schema.memberships).values({ id: m[name]!, workspaceId: ws, userId, role });
    }
    const [a] = await tx.select().from(schema.memberships).where(eq(schema.memberships.userId, alice));
    m.alice = a!.id;
  });
  await withWorkspace(t.database.db, { workspaceId: otherWs }, async (tx) => {
    const [o] = await tx.select().from(schema.memberships).where(eq(schema.memberships.userId, olga));
    m.olga = o!.id;
    await tx.insert(schema.teams).values({ id: newId("team"), workspaceId: otherWs, name: "Secret team" });
  });
});
afterAll(async () => { await t.teardown(); });

describe("team management", () => {
  let support: Team;
  it("admins create teams (name tidied, members de-duplicated, strategy defaults to manual) and everyone can list them", async () => {
    const res = await mkTeam({ name: "  Tier   2 ", member_ids: [m.cara, m.bob, m.cara] });
    expect(res.statusCode).toBe(201);
    support = res.json();
    expect(support).toMatchObject({ name: "Tier 2", assignment_strategy: "manual" });
    expect(support.member_ids).toEqual([m.bob, m.cara].sort());
    expect((await mkTeam({ name: "billing", assignment_strategy: "round_robin" })).statusCode).toBe(201);
    expect((await teams()).map((x) => x.name)).toEqual(["billing", "Tier 2"]);
    expect((await teams(vera)).map((x) => x.name)).toEqual(["billing", "Tier 2"]);
    expect((await teams(olga, otherWs)).map((x) => x.name)).toEqual(["Secret team"]);
  });

  it("refuses duplicates (any case), non-admins, unassignable or foreign members and unknown fields", async () => {
    expect((await mkTeam({ name: "TIER 2" })).statusCode).toBe(409);
    expect((await mkTeam({ name: "Agents only" }, bob)).statusCode).toBe(403);
    expect((await patchTeam(support.id, { name: "x" }, bob)).statusCode).toBe(403);
    const viewer = await mkTeam({ name: "With viewer", member_ids: [m.vera] });
    expect(viewer.statusCode).toBe(422);
    expect(JSON.stringify(viewer.json())).toContain(m.vera);
    expect((await mkTeam({ name: "Foreign", member_ids: [m.olga] })).statusCode).toBe(422);
    expect((await mkTeam({ name: "Extra", cursor: m.bob })).statusCode).toBe(422);
    expect((await mkTeam({ name: "" })).statusCode).toBe(422);
    expect((await patchTeam(support.id, {})).statusCode).toBe(422);
    expect((await patchTeam("tm_01ARZ3NDEKTSV4RRFFQ69G5FAV", { name: "ghost" })).statusCode).toBe(404);
  });

  it("renames, changes strategy and members, archives — every change audited; archived teams cannot be chosen", async () => {
    const res = await patchTeam(support.id, { name: "Support", assignment_strategy: "round_robin", member_ids: [m.bob, m.dan] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: "Support", assignment_strategy: "round_robin", member_ids: [m.bob, m.dan].sort() });
    const temp = (await mkTeam({ name: "Temp" })).json() as Team;
    expect((await patchTeam(temp.id, { archived: true })).statusCode).toBe(200);
    expect((await teams()).map((x) => x.name)).not.toContain("Temp");
    expect((await patchTeam(temp.id, { name: "again" })).statusCode).toBe(404);
    const refused = await t.app.inject({ method: "POST", url: "/v1/issues", headers: H(), payload: { title: "x", team_id: temp.id } });
    expect(refused.statusCode).toBe(422);
    expect((await mkTeam({ name: "temp" })).statusCode).toBe(201);   // the name is free again
    const log = (await t.app.inject({ url: "/v1/audit-log?limit=100", headers: H() })).json().data as { action: string; target_id: string; metadata: Record<string, unknown> }[];
    const updated = log.find((e) => e.action === "team.updated" && e.target_id === support.id)!;
    expect(updated.metadata).toMatchObject({ name: "Support", changes: { name: { from: "Tier 2", to: "Support" }, assignment_strategy: { from: "manual", to: "round_robin" }, members: { added: [m.dan], removed: [m.cara] } } });
    expect(log.some((e) => e.action === "team.archived" && e.target_id === temp.id)).toBe(true);
    expect(log.filter((e) => e.action === "team.created").length).toBe(4);
  });
});

describe("round-robin assignment", () => {
  let rr: Team;
  beforeAll(async () => {
    rr = (await mkTeam({ name: "Rotation", assignment_strategy: "round_robin", member_ids: [m.dan, m.bob, m.cara] })).json();
  });

  it("assigns new issues of a round-robin team to its members in turn, recorded as the automation", async () => {
    const got = [];
    for (let i = 0; i < 4; i++) got.push(assigneeOf(await mkIssue({ team_id: rr.id })));
    expect(got).toEqual([m.bob, m.cara, m.dan, m.bob]);
    const issue = await mkIssue({ team_id: rr.id });
    expect(assigneeOf(issue)).toBe(m.cara);
    const timeline = (await t.app.inject({ url: `/v1/issues/${issue.key}/timeline`, headers: H() })).json().data as { kind: string; event?: { type: string; actor: { type: string }; data: Record<string, unknown> } }[];
    const ev = timeline.find((x) => x.event?.type === "issue.assigned")!.event!;
    expect(ev.actor.type).toBe("system");
    expect(ev.data).toEqual({ from: null, to: m.cara, automation: "round_robin", team_id: rr.id });
  });

  it("never overrides a choice made in the request (an assignee, or explicitly nobody)", async () => {
    expect(assigneeOf(await mkIssue({ team_id: rr.id, assignee_membership_id: m.alice }))).toBe(m.alice);
    expect(assigneeOf(await mkIssue({ team_id: rr.id, assignee_membership_id: null }))).toBeNull();
    // The rotation did not advance for those: dan is next.
    expect(assigneeOf(await mkIssue({ team_id: rr.id }))).toBe(m.dan);
  });

  it("applies when an issue moves to the team, not when it already has an assignee, is done or the team is manual", async () => {
    const loose = await mkIssue({});
    expect(assigneeOf(loose)).toBeNull();
    expect(assigneeOf(await patchIssue(loose.key, { team_id: rr.id }))).toBe(m.bob);
    const kept = await mkIssue({});
    expect(assigneeOf(await patchIssue(kept.key, { team_id: rr.id, assignee_membership_id: null }))).toBeNull();
    const owned = await mkIssue({ assignee_membership_id: m.alice });
    expect(assigneeOf(await patchIssue(owned.key, { team_id: rr.id }))).toBe(m.alice);
    const done = await mkIssue({ category: "resolved" });
    expect(assigneeOf(await patchIssue(done.key, { team_id: rr.id }))).toBeNull();
    const manual = (await mkTeam({ name: "Manual", member_ids: [m.bob] })).json() as Team;
    expect(assigneeOf(await mkIssue({ team_id: manual.id }))).toBeNull();
    // Unassigning later does not re-trigger (the team did not change).
    const again = await mkIssue({ team_id: rr.id });
    expect(assigneeOf(again)).toBe(m.cara);
    expect(assigneeOf(await patchIssue(again.key, { assignee_membership_id: null }))).toBeNull();
    expect(assigneeOf(await patchIssue(again.key, { title: "Still help" }))).toBeNull();
  });

  it("bulk moves rotate too; deactivated members are skipped; nobody eligible leaves the issue unassigned", async () => {
    const a = await mkIssue({}); const b = await mkIssue({});
    const res = await t.app.inject({ method: "POST", url: "/v1/issues/bulk", headers: H(), payload: { issues: [a.key, b.key], changes: { team_id: rr.id } } });
    expect(res.statusCode).toBe(200);
    expect((res.json().results as { issue: { assignee: { membership_id: string } } }[]).map((r) => r.issue.assignee.membership_id)).toEqual([m.dan, m.bob]);
    await withWorkspace(t.database.db, { workspaceId: ws }, (tx) => tx.update(schema.memberships).set({ status: "deactivated" }).where(eq(schema.memberships.id, m.cara!)));
    expect(assigneeOf(await mkIssue({ team_id: rr.id }))).toBe(m.dan);   // cara skipped
    const lonely = (await mkTeam({ name: "Lonely", assignment_strategy: "round_robin", member_ids: [m.bob] })).json() as Team;
    await withWorkspace(t.database.db, { workspaceId: ws }, (tx) => tx.update(schema.memberships).set({ status: "deactivated" }).where(eq(schema.memberships.id, m.bob!)));
    expect(assigneeOf(await mkIssue({ team_id: lonely.id }))).toBeNull();
    await withWorkspace(t.database.db, { workspaceId: ws }, (tx) => tx.update(schema.memberships).set({ status: "active" }).where(eq(schema.memberships.id, m.bob!)));
    await withWorkspace(t.database.db, { workspaceId: ws }, (tx) => tx.update(schema.memberships).set({ status: "active" }).where(eq(schema.memberships.id, m.cara!)));
  });

  it("spreads concurrent issues evenly (the team row serialises picks)", async () => {
    const even = (await mkTeam({ name: "Even", assignment_strategy: "round_robin", member_ids: [m.bob, m.cara, m.dan] })).json() as Team;
    // Moves of existing issues (unlike creation, they do not also queue on the issue-number counter).
    const loose = [];
    for (let i = 0; i < 9; i++) loose.push(await mkIssue({}));
    const made = await Promise.all(loose.map((i) => patchIssue(i.key, { team_id: even.id })));
    const counts = new Map<string, number>();
    for (const i of made) counts.set(assigneeOf(i)!, (counts.get(assigneeOf(i)!) ?? 0) + 1);
    expect([...counts.values()]).toEqual([3, 3, 3]);
  });
});
