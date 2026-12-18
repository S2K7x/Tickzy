import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";
import { attentionPath, countDelta, overviewPath, signalText, type AnalyticsAttention, type AnalyticsOverview, type AttentionAccount } from "./lib/analytics.ts";
import { listQuery, type Issue } from "./lib/issues.ts";

const STATS = {
  counts: { open: 3, waiting_on_us: 2, waiting_on_customer: 1, mine: 0, unassigned: 1, breaching: 2, done: 4 },
  kpis: { new_today: 1, new_yesterday: 1, waiting_on_us: 2, avg_wait_seconds: 600, waiting_on_customer: 1, resolved_7d: 1, resolved_prev_7d: 1, median_first_response_seconds_7d: 600 },
  series: Array.from({ length: 14 }, (_, i) => ({ day: `2026-11-${String(10 + i)}`, created: 0, resolved: 0, first_responses: 0, customer_messages: 0, team_replies: 0 })),
};
const comp = { met: 0, missed: 0, rate: null };
const totals = { created: 0, resolved: 0, first_responses: 0, median_first_response_seconds: null, p90_first_response_seconds: null, median_resolution_seconds: null,
  sla: { ...comp, by_metric: { first_response: comp, next_response: comp, follow_up: comp, resolution: comp } } };
const overview = (): AnalyticsOverview => ({
  range: { from: "2026-11-01", to: "2026-11-30", days: 30 }, previous_range: { from: "2026-10-02", to: "2026-10-31" }, channels: null, open_issues: 3,
  current: totals, previous: totals, by_channel: [], series: [{ day: "2026-11-01", created: 0, created_by_channel: {}, resolved: 0, first_responses: 0, median_first_response_seconds: null }],
  ai_resolution_rate: null, freshness: { pending_days: 0, computed_at: new Date().toISOString() },
});

const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
function issue(n: number, o: Partial<Issue> = {}): Issue {
  return {
    id: `iss_${n}`, key: `ACME-${n}`, number: n, title: `Issue ${n}`, status: { category: "waiting_on_us", id: "sts_1", name: "Waiting on us" }, priority: "high",
    assignee: null, team_id: null, account: null, requester: null, channel: "email", product_area: null, labels: [], fields: {},
    sla: [], first_response_at: null, resolved_at: null, created_at: "2026-11-20T10:00:00Z", updated_at: "2026-11-20T10:00:00Z", version: 1, ...o,
  } as Issue;
}
const atRisk = [
  issue(7, { title: "Invoices fail to export", account: { id: "acc_1", name: "Acme Corp", tier: "Enterprise" }, channel: "slack",
    assignee: { membership_id: "mem_1", user_id: "usr_1", name: "Dana Lee", email: "dana@example.com" },
    sla: [{ metric: "first_response", state: "breached", due_at: null, warn_at: null, warned: true, started_at: "2026-11-20T10:00:00Z", finished_at: inMinutes(-30), target_minutes: 60, consumed_ms: 3_600_000 }] }),
  issue(9, { title: "SSO loop", sla: [{ metric: "resolution", state: "running", due_at: inMinutes(45), warn_at: inMinutes(-5), warned: true, started_at: "2026-11-20T10:00:00Z", finished_at: null, target_minutes: 480, consumed_ms: 0 }] }),
];
const account = (o: Partial<AttentionAccount>): AttentionAccount => ({ id: "acc_1", name: "Acme Corp", tier: null, open_issues: 0, breaching: 0, urgent_open: 0, created: 0, created_previous: 0, signals: [], ...o });
const attention = (o: Partial<AnalyticsAttention> = {}): AnalyticsAttention => ({
  range: { from: "2026-11-01", to: "2026-11-30", days: 30 }, previous_range: { from: "2026-10-02", to: "2026-10-31" }, channels: null,
  accounts: { total: 12, data: [
    account({ id: "acc_1", name: "Acme Corp", tier: "Enterprise", open_issues: 2, breaching: 1, created: 2, signals: ["sla_breach"] }),
    account({ id: "acc_2", name: "Globex", open_issues: 3, urgent_open: 2, breaching: 2, created: 6, created_previous: 1, signals: ["sla_breach", "urgent_open", "volume_spike"] }),
  ] },
  product_areas: { created: 20, unset: 5, data: [
    { product_area: "Billing", created: 9, previous: 4, open: 3 },
    { product_area: "SSO", created: 4, previous: 6, open: 1 },
    { product_area: "API", created: 2, previous: 2, open: 0 },
  ] },
  ...o,
});

const RISK_PATH = (channel = "") => `GET /v1/issues?${listQuery("breaching", "sla", channel ? { channel } : {})}&limit=10`;
const base = (over: Parameters<typeof mockApi>[0] = {}) => mockApi({
  "GET /v1/auth/session": { status: 200, body: SIGNED_IN },
  "GET /v1/issues/stats": { status: 200, body: STATS },
  "GET /v1/issues?status=triage,waiting_on_us,waiting_on_customer,blocked&sort=newest&limit=50": { status: 200, body: { data: [], next_cursor: null } },
  "GET /v1/members": { status: 200, body: { data: [] } },
  [`GET ${overviewPath(30, "")}`]: { status: 200, body: overview() },
  [RISK_PATH()]: { status: 200, body: { data: atRisk, next_cursor: null } },
  [`GET ${attentionPath(30, "")}`]: { status: 200, body: attention() },
  ...over,
});
const region = (name: string) => screen.findByRole("region", { name });

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });

describe("attention helpers", () => {
  it("signals are plain words with their counts", () => {
    const a = account({ breaching: 1, urgent_open: 3, created: 6, created_previous: 2 });
    expect(signalText(a, "sla_breach")).toBe("1 issue with SLA at risk");
    expect(signalText({ ...a, breaching: 2 }, "sla_breach")).toBe("2 issues with SLA at risk");
    expect(signalText(a, "urgent_open")).toBe("3 urgent open issues");
    expect(signalText({ ...a, urgent_open: 1 }, "urgent_open")).toBe("1 urgent open issue");
    expect(signalText(a, "volume_spike")).toBe("6 new issues vs 2 before");
  });
  it("deltas say which way and how much", () => {
    expect(countDelta(9, 4)).toEqual({ text: "↑ 5", up: true });
    expect(countDelta(4, 6)).toEqual({ text: "↓ 2", up: false });
    expect(countDelta(2, 2)).toEqual({ text: "no change", up: null });
    expect(attentionPath(7, "email", new Date("2026-03-01T12:00:00Z"))).toBe("/v1/analytics/attention?from=2026-02-23&to=2026-03-01&channel=email");
  });
});

describe("Overview › attention lists (T-406b)", () => {
  it("SLA at risk lists the Breaching view with links to the issues and to the inbox", async () => {
    const calls = base();
    await renderAt("/");
    const risk = await region("SLA at risk");
    await within(risk).findByText("Invoices fail to export");
    expect(risk.textContent).toContain("2 issues, earliest deadline first");
    const rows = within(risk).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("ACME-7");
    expect(rows[0]!.textContent).toContain("Acme Corp");
    expect(rows[0]!.textContent).toContain("Dana Lee");
    expect(within(rows[0]!).getByLabelText("SLA breached: first response")).toBeTruthy();
    expect(within(rows[1]!).getByLabelText(/^SLA resolution due in (44|45)m, at risk$/)).toBeTruthy();
    expect(rows[1]!.textContent).toContain("Unassigned");
    expect(within(rows[0]!).getByRole("link").getAttribute("href")).toBe("/inbox?issue=ACME-7");
    expect(within(risk).getByRole("link", { name: "View all" }).getAttribute("href")).toBe("/inbox?view=breaching&sort=sla");
    // The query is the inbox's Breaching view, earliest deadline first, for the current workspace.
    const call = calls.find((c) => c.url.startsWith("/v1/issues?") && c.url.includes("sla=breaching"))!;
    expect(call.url).toBe(RISK_PATH().slice(4));
    expect(call.headers["tickzy-workspace"]).toBe(SIGNED_IN.workspaces[0]!.workspace_id);
  });

  it("accounts needing attention: ranked rows with signals in words, links, count beyond the first 10, definition", async () => {
    base();
    await renderAt("/");
    const acc = await region("Accounts needing attention");
    await within(acc).findByText("Globex");
    expect(acc.textContent).toContain("2 of 12 accounts");
    const items = within(acc).getAllByRole("listitem").filter((li) => li.parentElement?.getAttribute("aria-label") === null);
    expect(items.map((li) => within(li).getByRole("link").textContent)).toEqual(["Acme Corp", "Globex"]);
    expect(within(acc).getByRole("link", { name: "Acme Corp" }).getAttribute("href")).toBe("/accounts/acc_1");
    expect(acc.textContent).toContain("Enterprise");
    const globex = within(acc).getByRole("list", { name: "Signals for Globex" });
    expect(within(globex).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["2 issues with SLA at risk", "2 urgent open issues", "6 new issues vs 1 before"]);
    const info = within(acc).getByRole("button", { name: "How “Accounts needing attention” is chosen" });
    await userEvent.click(info);
    expect(info.getAttribute("aria-expanded")).toBe("true");
    expect(acc.textContent).toContain("at least 3 new issues in the range and at least twice as many");
  });

  it("top product areas: counts, change vs before, still open, and the share without an area", async () => {
    base();
    await renderAt("/");
    const areas = await region("Top product areas");
    await within(areas).findByText("Billing");
    expect(areas.textContent).toContain("15 of 20 new issues have a product area");
    const rows = within(areas).getAllByRole("row").slice(1).map((r) => [...r.querySelectorAll("th,td")].map((c) => c.textContent));
    expect(rows).toEqual([
      ["Billing", "9", "↑ 5 (previous period 4)", "3"],
      ["SSO", "4", "↓ 2 (previous period 6)", "1"],
      ["API", "2", "no change (previous period 2)", "0"],
    ]);
  });

  it("range and channel filters drive the attention lists", async () => {
    const calls = base({
      [`GET ${overviewPath(7, "")}`]: { status: 200, body: overview() },
      [`GET ${overviewPath(7, "slack")}`]: { status: 200, body: overview() },
      [`GET ${attentionPath(7, "")}`]: { status: 200, body: attention({ accounts: { total: 0, data: [] } }) },
      [`GET ${attentionPath(7, "slack")}`]: { status: 200, body: attention({ accounts: { total: 0, data: [] }, product_areas: { created: 0, unset: 0, data: [] } }) },
      [RISK_PATH("slack")]: { status: 200, body: { data: [], next_cursor: null } },
    });
    await renderAt("/");
    await within(await region("Accounts needing attention")).findByText("Globex");
    await userEvent.click(screen.getByRole("button", { name: "7 days" }));
    const acc = await region("Accounts needing attention");
    await within(acc).findByText("No account shows an SLA risk, an urgent issue or a spike in new issues.");
    expect(acc.textContent).toContain("None in this range");
    await userEvent.selectOptions(screen.getByLabelText("Channel"), "slack");
    const risk = await region("SLA at risk");
    await within(risk).findByText("No SLA timer is at risk or breached right now.");
    expect(within(risk).getByRole("link", { name: "View all" }).getAttribute("href")).toBe("/inbox?view=breaching&sort=sla&channel=slack");
    await within(await region("Top product areas")).findByText("Nothing to rank: no issues were created in this range.");
    expect(calls.some((c) => c.url === attentionPath(7, "slack"))).toBe(true);
    expect(calls.some((c) => c.url === RISK_PATH("slack").slice(4))).toBe(true);
  });

  it("issues without a product area say so instead of an empty ranking; the section passes axe", async () => {
    base({ [`GET ${attentionPath(30, "")}`]: { status: 200, body: attention({ product_areas: { created: 6, unset: 6, data: [] } }) } });
    await renderAt("/");
    const areas = await region("Top product areas");
    await within(areas).findByText("No issue in this range has a product area yet. Set one in an issue's details.");
    expect(areas.textContent).toContain("0 of 6 new issues have a product area");
    await within(await region("SLA at risk")).findByText("SSO loop");
    const results = await axe.run(screen.getByRole("region", { name: "Performance" }), { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  });

  it("a failed load says so in each list instead of showing nothing", async () => {
    const err = { status: 500, body: { error: { code: "internal", message: "Boom", request_id: "r" } } };
    base({ [`GET ${attentionPath(30, "")}`]: err, [RISK_PATH()]: err });
    await renderAt("/");
    await waitFor(() => expect(screen.getAllByRole("alert").map((a) => a.textContent).sort()).toEqual([
      "Couldn't load accounts: Boom", "Couldn't load issues at risk: Boom", "Couldn't load product areas: Boom",
    ]));
  });
});
