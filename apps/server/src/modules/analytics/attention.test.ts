import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId } from "@tickzy/shared";
import { withWorkspace, type ChannelKind } from "@tickzy/db";
import { auth, setupTestApp } from "../../test-helpers.ts";
import { changeStatus, createIssue } from "../issues/domain.ts";

/**
 * Overview attention lists (T-406b, ADR-053): accounts needing attention and top product areas, from a fixture with
 * hand-computed answers. Range 2026-03-01 … 03-07, previous period 02-22 … 02-28.
 */
let t: Awaited<ReturnType<typeof setupTestApp>>;
let alice: string; let olga: string;
let ws: string; let otherWs: string;
let policyId: string;
const acc: Record<string, string> = {};
const ids: Record<string, string> = {};

const inWs = <T>(fn: (tx: Parameters<Parameters<typeof withWorkspace>[2]>[0]) => Promise<T>, w = ws) => withWorkspace(t.database.db, { workspaceId: w }, fn);
const get = (q = "from=2026-03-01&to=2026-03-07", u = alice, w = ws) => t.app.inject({ url: `/v1/analytics/attention?${q}`, headers: auth(u, w) });
const ok = async (q?: string, u?: string, w?: string) => { const res = await get(q, u, w); expect(res.statusCode, res.body).toBe(200); return res.json(); };

async function account(name: string, tier: string | null = null, w = ws, u = alice) {
  const res = await t.app.inject({ method: "POST", url: "/v1/accounts", headers: auth(u, w), payload: { name, ...(tier ? { tier } : {}) } });
  expect(res.statusCode, res.body).toBe(201);
  acc[name] = res.json().id;
  return acc[name]!;
}

/** Creates an issue through the domain code, then sets the fixture's clock, status, priority and product area (owner connection). */
async function issue(name: string, at: string, o: { account?: string; category?: string; priority?: string; channel?: ChannelKind; area?: string; firstResponse?: string } = {}, w = ws) {
  const i = await inWs((tx) => createIssue(tx, w, { type: "user", id: alice }, { title: name, channelKind: o.channel ?? "email", accountId: o.account ? acc[o.account]! : null }), w);
  const category = o.category ?? "triage";
  await t.owner.query(
    `UPDATE issues SET created_at = $2, status_category = $3, priority = $4, product_area = $5, first_response_at = $6,
       status_id = (SELECT id FROM statuses s WHERE s.workspace_id = issues.workspace_id AND s.category = $3 AND s.is_default)
     WHERE id = $1`,
    [i.id, at, category, o.priority ?? "normal", o.area ?? null, o.firstResponse ?? null],
  );
  ids[name] = i.id;
  return i.id;
}
async function timer(issueId: string, metric: string, state: "running" | "breached", opts: { warned?: boolean } = {}) {
  await t.owner.query(
    `INSERT INTO sla_targets (id, workspace_id, issue_id, policy_id, metric, state, target_ms, started_at, consumed_ms, resumed_at, due_at, warn_at, warned_at, finished_at)
     SELECT $1, $2, $3, $4, $5, $6, 3600000, now() - interval '50 minutes', 0, r, CASE WHEN r IS NOT NULL THEN now() + interval '10 minutes' END,
       CASE WHEN r IS NOT NULL THEN now() - interval '2 minutes' END, CASE WHEN $7::boolean THEN now() - interval '1 minute' END,
       CASE WHEN $6 = 'breached' THEN now() - interval '1 minute' END
     FROM (SELECT CASE WHEN $6 = 'running' THEN now() - interval '50 minutes' END AS r) x`,
    [newId("slaTarget"), ws, issueId, policyId, metric, state, opts.warned ?? false],
  );
}

beforeAll(async () => {
  t = await setupTestApp();
  alice = await t.createUser("alice@example.com");
  olga = await t.createUser("olga@example.com");
  ws = (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(alice), payload: { name: "acme", slug: "acme", issue_prefix: "ACME" } })).json().id;
  otherWs = (await t.app.inject({ method: "POST", url: "/v1/workspaces", headers: auth(olga), payload: { name: "other", slug: "other", issue_prefix: "OTH" } })).json().id;

  for (const [name, tier] of [["Acme", "Enterprise"], ["Beta", null], ["Gamma", null], ["Delta", null], ["Epsilon", null], ["Zeta", null], ["Eta", null], ["Theta", null]] as const) await account(name, tier);
  await issue("A1", "2026-03-02T10:00:00Z", { account: "Acme", area: "Billing" }); // open, first response breached and owed
  await issue("A3", "2026-03-03T10:00:00Z", { account: "Acme", area: "Billing", category: "resolved" });
  await issue("B1", "2026-02-25T10:00:00Z", { account: "Beta", category: "waiting_on_us", priority: "urgent", channel: "slack" }); // urgent, open
  for (const n of ["G1", "G2", "G3"]) await issue(n, "2026-03-04T10:00:00Z", { account: "Gamma", area: "Sync", category: "resolved" });
  await issue("G0", "2026-02-24T10:00:00Z", { account: "Gamma", area: "Sync", category: "closed" }); // 3 ≥ 2 × 1: spike
  for (const n of ["D1", "D2", "D3"]) await issue(n, "2026-03-05T10:00:00Z", { account: "Delta", area: "API" });
  for (const n of ["D4", "D5"]) await issue(n, "2026-02-23T10:00:00Z", { account: "Delta", area: "API", category: "closed" }); // 3 < 2 × 2: no spike
  await issue("D6", "2026-03-05T11:00:00Z", { account: "Delta", area: "API", category: "ignored" }); // would make 4 = 2 × 2 if ignored issues counted
  await issue("D7", "2026-03-05T12:00:00Z", { account: "Delta", area: "API", category: "closed" }); // merged into D1: not a fourth issue
  await t.owner.query("UPDATE issues SET merged_into_issue_id = $2 WHERE id = $1", [ids.D7, ids.D1]);
  await issue("S0", "2026-02-26T10:00:00Z", { area: "Sync" }); // previous period, still open: not one of the range's open issues
  await issue("E1", "2026-03-02T10:00:00Z", { account: "Epsilon", category: "ignored", priority: "urgent", area: "Spam" }); // ignored: never counts
  await issue("Z1", "2026-03-02T10:00:00Z", { account: "Zeta", priority: "urgent" }); // account deleted below
  await issue("H1", "2026-03-06T10:00:00Z", { account: "Eta", category: "waiting_on_us" }); // running timer past its warning: at risk
  await issue("T1", "2026-03-06T10:00:00Z", { account: "Theta", category: "waiting_on_us", firstResponse: "2026-03-06T11:00:00Z" }); // breach no longer owed
  await issue("L1", "2026-03-08T00:00:00Z", { area: "Late" }); // first second after the range
  await issue("N1", "2026-03-01T00:00:00Z"); // first second of the range, no account, no area
  expect((await t.app.inject({ method: "DELETE", url: `/v1/accounts/${acc.Zeta}`, headers: auth(alice, ws) })).statusCode).toBeLessThan(300);
  await t.owner.query(`UPDATE issues SET account_id = $2 WHERE id = $1`, [ids.Z1, acc.Zeta]); // keep the link: a deleted account is still never listed

  const res = await t.app.inject({ method: "POST", url: "/v1/sla/policies", headers: auth(alice, ws), payload: { name: "All", targets: { first_response: { minutes: 60 } } } });
  expect(res.statusCode, res.body).toBe(201);
  policyId = res.json().id;
  await timer(ids.A1!, "first_response", "breached");
  await timer(ids.H1!, "first_response", "running", { warned: true });
  await timer(ids.T1!, "first_response", "breached");

  // Another tenant with an urgent open issue on its own account.
  const other = await account("Other Co", null, otherWs, olga);
  await inWs(async (tx) => {
    const i = await createIssue(tx, otherWs, { type: "user", id: olga }, { title: "theirs", channelKind: "email", accountId: other, priority: "urgent" });
    return i;
  }, otherWs);
});
afterAll(async () => { await t.teardown(); });

const row = (name: string, n: { open: number; breaching: number; urgent: number; created: number; prev: number; signals: string[] }, tier: string | null = null) => ({
  id: acc[name], name, tier, open_issues: n.open, breaching: n.breaching, urgent_open: n.urgent, created: n.created, created_previous: n.prev, signals: n.signals,
});

describe("GET /v1/analytics/attention", () => {
  it("lists accounts with a signal, ranked, and the top product areas (hand-computed)", async () => {
    const a = await ok();
    expect(a.range).toEqual({ from: "2026-03-01", to: "2026-03-07", days: 7 });
    expect(a.previous_range).toEqual({ from: "2026-02-22", to: "2026-02-28" });
    expect(a.channels).toBeNull();
    expect(a.accounts).toEqual({
      total: 4,
      data: [
        row("Acme", { open: 1, breaching: 1, urgent: 0, created: 2, prev: 0, signals: ["sla_breach"] }, "Enterprise"),
        row("Eta", { open: 1, breaching: 1, urgent: 0, created: 1, prev: 0, signals: ["sla_breach"] }),
        row("Beta", { open: 1, breaching: 0, urgent: 1, created: 0, prev: 1, signals: ["urgent_open"] }),
        row("Gamma", { open: 0, breaching: 0, urgent: 0, created: 3, prev: 1, signals: ["volume_spike"] }),
      ],
    });
    // 12 created in the range (E1 ignored, L1 after it); Z1, H1, T1, N1 have no area. API and Sync tie on 3 → by name.
    expect(a.product_areas).toEqual({
      created: 12, unset: 4,
      data: [
        { product_area: "API", created: 3, previous: 2, open: 3 },
        { product_area: "Sync", created: 3, previous: 2, open: 0 },
        { product_area: "Billing", created: 2, previous: 0, open: 1 },
      ],
    });
  });

  it("applies the channel filter to both lists", async () => {
    const a = await ok("from=2026-03-01&to=2026-03-07&channel=slack");
    expect(a.channels).toEqual(["slack"]);
    expect(a.accounts).toEqual({ total: 1, data: [row("Beta", { open: 1, breaching: 0, urgent: 1, created: 0, prev: 1, signals: ["urgent_open"] })] });
    expect(a.product_areas).toEqual({ created: 0, unset: 0, data: [] });
  });

  it("moves with the range: a one-day range makes a spike out of the same three issues", async () => {
    const a = await ok("from=2026-03-04&to=2026-03-04");
    expect(a.previous_range).toEqual({ from: "2026-03-03", to: "2026-03-03" });
    expect(a.accounts.data.find((r: { name: string }) => r.name === "Gamma")).toEqual(row("Gamma", { open: 0, breaching: 0, urgent: 0, created: 3, prev: 0, signals: ["volume_spike"] }));
    expect(a.product_areas.data).toEqual([{ product_area: "Sync", created: 3, previous: 0, open: 0 }]);
  });

  it("matches the documented reference SQL run on the raw tables (metrics-definitions.md)", async () => {
    const doc = readFileSync("../../docs/blueprint/metrics-definitions.md", "utf8"); // tests run in apps/server
    const blocks = Object.fromEntries([...doc.matchAll(/```sql\n-- list: (\w+)\n([\s\S]*?)```/g)].map((m) => [m[1]!, m[2]!]));
    expect(Object.keys(blocks).sort()).toEqual(["accounts_needing_attention", "top_product_areas"]);
    for (const [from, to, prevFrom] of [["2026-03-01", "2026-03-07", "2026-02-22"], ["2026-03-04", "2026-03-04", "2026-03-03"], ["2026-02-22", "2026-02-28", "2026-02-15"]] as const) {
      const a = await ok(`from=${from}&to=${to}`);
      const params = [ws, from, to, prevFrom];
      const accounts = (await t.owner.query(blocks.accounts_needing_attention!, params)).rows;
      expect({ from, accounts }).toEqual({ from, accounts: a.accounts.data.map(({ id, open_issues, breaching, urgent_open, created, created_previous }: Record<string, unknown>) => ({ id, open_issues, breaching, urgent_open, created, created_previous })) });
      const areas = (await t.owner.query(blocks.top_product_areas!, params)).rows;
      expect({ from, areas }).toEqual({ from, areas: a.product_areas.data });
    }
  });

  it("follows the real write paths: resolving the breaching issue takes the account off the list", async () => {
    await inWs((tx) => changeStatus(tx, ws, { type: "user", id: alice }, ids.A1!, { category: "resolved" }));
    const a = await ok();
    expect(a.accounts.data.map((r: { name: string }) => r.name)).toEqual(["Eta", "Beta", "Gamma"]);
    expect(a.product_areas.data.find((p: { product_area: string }) => p.product_area === "Billing")).toEqual({ product_area: "Billing", created: 2, previous: 0, open: 0 });
  });

  it("never leaks across tenants", async () => {
    const theirs = await ok("from=2026-03-01&to=2026-03-07", olga, otherWs);
    expect(theirs.accounts.data.map((r: { name: string }) => r.name)).toEqual(["Other Co"]);
    expect(theirs.product_areas).toEqual({ created: 0, unset: 0, data: [] });
    expect((await get(undefined, olga, ws)).statusCode).toBe(404); // not a member: the workspace is not disclosed
  });

  it("validates the range and the channel list, and needs a member", async () => {
    for (const q of ["from=2026-03-08&to=2026-03-01", "from=2025-01-01&to=2026-03-01", "from=2026-02-30", "channel=fax", "extra=1"]) {
      expect((await get(q)).statusCode, q).toBe(422);
    }
    expect((await t.app.inject({ url: "/v1/analytics/attention", headers: { "tickzy-workspace": ws } })).statusCode).toBe(401);
  });
});
