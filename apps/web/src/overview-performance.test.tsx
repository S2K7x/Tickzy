import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";
import { attentionPath, formatRate, overviewCsv, overviewPath, rangeFor, volumeBuckets, type AnalyticsOverview, type SeriesDay } from "./lib/analytics.ts";
import { listQuery } from "./lib/issues.ts";

const STATS = {
  counts: { open: 7, waiting_on_us: 3, waiting_on_customer: 2, mine: 1, unassigned: 4, done: 12 },
  kpis: { new_today: 6, new_yesterday: 4, waiting_on_us: 3, avg_wait_seconds: 7200, waiting_on_customer: 2, resolved_7d: 12, resolved_prev_7d: 10, median_first_response_seconds_7d: 1500 },
  series: Array.from({ length: 14 }, (_, i) => ({ day: `2026-11-${String(10 + i)}`, created: 1, resolved: 0, first_responses: 1, customer_messages: 1, team_replies: 1 })),
};
const comp = (met: number, missed: number) => ({ met, missed, rate: met + missed ? met / (met + missed) : null });
const totals = (o: Partial<AnalyticsOverview["current"]> = {}): AnalyticsOverview["current"] => ({
  created: 0, resolved: 0, first_responses: 0, median_first_response_seconds: null, p90_first_response_seconds: null, median_resolution_seconds: null,
  sla: { ...comp(0, 0), by_metric: { first_response: comp(0, 0), next_response: comp(0, 0), follow_up: comp(0, 0), resolution: comp(0, 0) } }, ...o,
});
const day = (d: number, o: Partial<SeriesDay> = {}): SeriesDay => ({
  day: new Date(Date.UTC(2026, 10, 1) + d * 86_400_000).toISOString().slice(0, 10), created: 0, created_by_channel: {}, resolved: 0, first_responses: 0, median_first_response_seconds: null, ...o,
});
function overview(days: number, over: Partial<AnalyticsOverview> = {}): AnalyticsOverview {
  const series = Array.from({ length: days }, (_, i) => day(i));
  series[1] = day(1, { created: 3, created_by_channel: { email: 2, slack: 1 }, first_responses: 2, median_first_response_seconds: 1500 });
  series[2] = day(2, { created: 1, created_by_channel: { widget: 1 }, resolved: 1, first_responses: 1, median_first_response_seconds: 3600 });
  return {
    range: { from: series[0]!.day, to: series[days - 1]!.day, days }, previous_range: { from: "2026-10-01", to: "2026-10-31" }, channels: null,
    open_issues: 9,
    current: totals({ created: 4, resolved: 1, first_responses: 3, median_first_response_seconds: 1500, p90_first_response_seconds: 3240, median_resolution_seconds: 7200,
      sla: { ...comp(8, 2), by_metric: { first_response: comp(5, 1), next_response: comp(0, 0), follow_up: comp(0, 0), resolution: comp(3, 1) } } }),
    previous: totals({ created: 2, median_first_response_seconds: 3000, sla: { ...comp(3, 1), by_metric: totals().sla.by_metric } }),
    by_channel: [{ channel: "email", created: 2, resolved: 0 }, { channel: "slack", created: 1, resolved: 1 }, { channel: "widget", created: 1, resolved: 0 }],
    series, ai_resolution_rate: null, freshness: { pending_days: 0, computed_at: new Date().toISOString() }, ...over,
  };
}
const base = (over: Parameters<typeof mockApi>[0] = {}) => mockApi({
  "GET /v1/auth/session": { status: 200, body: SIGNED_IN },
  "GET /v1/issues/stats": { status: 200, body: STATS },
  "GET /v1/issues?status=triage,waiting_on_us,waiting_on_customer,blocked&sort=newest&limit=50": { status: 200, body: { data: [], next_cursor: null } },
  "GET /v1/members": { status: 200, body: { data: [] } },
  [`GET ${overviewPath(30, "")}`]: { status: 200, body: overview(30) },
  // The attention lists below Performance (T-406b) have their own tests (overview-attention.test.tsx).
  [`GET /v1/issues?${listQuery("breaching", "sla")}&limit=10`]: { status: 200, body: { data: [], next_cursor: null } },
  [`GET ${attentionPath(30, "")}`]: { status: 200, body: { accounts: { total: 0, data: [] }, product_areas: { created: 0, unset: 0, data: [] } } },
  ...over,
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });

describe("analytics helpers", () => {
  it("ranges are the last N UTC days including today", () => {
    expect(rangeFor(30, new Date("2026-12-17T23:30:00Z"))).toEqual({ from: "2026-11-18", to: "2026-12-17" });
    expect(rangeFor(7, new Date("2026-03-01T00:00:00Z"))).toEqual({ from: "2026-02-23", to: "2026-03-01" });
    expect(overviewPath(7, "slack", new Date("2026-03-01T12:00:00Z"))).toBe("/v1/analytics/overview?from=2026-02-23&to=2026-03-01&channel=slack");
  });

  it("buckets daily up to 31 days and weekly beyond, summing channels", () => {
    const o = overview(30);
    expect(volumeBuckets(o.series)).toHaveLength(30);
    expect(volumeBuckets(o.series)[1]).toMatchObject({ total: 3, by: { email: 2, slack: 1 }, label: "Nov 2" });
    const w = volumeBuckets(overview(90).series);
    expect(w).toHaveLength(13);
    expect(w[0]).toMatchObject({ from: "2026-11-01", to: "2026-11-07", total: 4, by: { email: 2, slack: 1, widget: 1 }, label: "Nov 1 – Nov 7" });
    expect(w[12]).toMatchObject({ from: "2027-01-24", to: "2027-01-29" });
    expect(volumeBuckets(overview(31).series)).toHaveLength(31);
  });

  it("rates are percentages, null is a dash (never 0%)", () => {
    expect(formatRate(0.8)).toBe("80%");
    expect(formatRate(2 / 3)).toBe("66.7%");
    expect(formatRate(0)).toBe("0%");
    expect(formatRate(null)).toBe("—");
  });

  it("CSV has one row per day and a column per channel (only the filtered ones)", () => {
    const csv = overviewCsv(overview(3)).split("\r\n");
    expect(csv[0]).toBe("day,created,created_slack,created_email,created_widget,created_api,created_ui,resolved,first_responses,median_first_response_seconds");
    expect(csv[2]).toBe("2026-11-02,3,1,2,0,0,0,0,2,1500");
    expect(csv[1]).toBe("2026-11-01,0,0,0,0,0,0,0,0,");
    expect(csv).toHaveLength(5);
    const one = overviewCsv({ ...overview(3), channels: ["email"] }).split("\r\n");
    expect(one[0]).toBe("day,created,created_email,resolved,first_responses,median_first_response_seconds");
  });
});

describe("Overview › Performance (T-406)", () => {
  it("shows the four KPI cards with deltas and definitions, the charts and their data", async () => {
    base();
    await renderAt("/");
    const kpis = await screen.findByRole("region", { name: "Performance numbers" });
    const card = (label: string) => within(kpis).getByText(label).closest("div")!;
    expect(card("Open issues").textContent).toContain("9right now");
    expect(card("Median first response").textContent).toContain("25 min");
    expect(card("Median first response").textContent).toContain("↓ 50% vs previous");
    expect(within(card("Median first response")).getByText("↓ 50%").className).toContain("text-success");
    expect(card("Median first response").textContent).toContain("90th percentile 54 min · 3 answered");
    expect(card("SLA compliance").textContent).toContain("80%");
    expect(card("SLA compliance").textContent).toContain("↑ 5 pts vs previous");
    expect(card("SLA compliance").textContent).toContain("8 met · 2 missed");
    expect(card("AI resolution rate").textContent).toContain("—Not available yet");
    // Definitions are hidden until asked for.
    const how = within(kpis).getByRole("button", { name: "How sla compliance is measured" });
    expect(how.getAttribute("aria-expanded")).toBe("false");
    const def = document.getElementById(how.getAttribute("aria-controls")!)!;
    expect(def.hidden).toBe(true);
    await userEvent.click(how);
    expect(def.hidden).toBe(false);
    expect(def.textContent).toMatch(/met ÷ \(met \+ missed\)/);

    const perf = screen.getByRole("region", { name: "Performance" });
    expect(perf.textContent).toMatch(/Updated now/);
    const volume = within(perf).getByRole("region", { name: "Volume by channel" });
    expect(volume.textContent).toContain("4 created · 1 resolved · median resolution 2.0 h · daily");
    expect(within(volume).getByRole("list", { name: "Channels" }).textContent).toBe("Slack 1Email 2Chat 1");
    expect(volume.querySelectorAll('rect[data-channel="email"]')).toHaveLength(1);
    const vt = within(volume).getByRole("table");
    expect(within(vt).getAllByRole("row")).toHaveLength(31);
    expect(within(vt).getByRole("row", { name: /^Nov 2 / }).textContent).toBe("Nov 23120");
    const frt = within(perf).getByRole("region", { name: "First response by day" });
    expect(frt.textContent).toContain("2 of 30 days with a first response · longest day 1.0 h");
    expect(within(within(frt).getByRole("table")).getByRole("row", { name: /^Nov 3 / }).textContent).toBe("Nov 31.0 h1");

    const results = await axe.run(document.body, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
  });

  it("range and channel drive the query; 90 days are shown as weekly bars", async () => {
    const calls = base({
      [`GET ${overviewPath(7, "")}`]: { status: 200, body: overview(7) },
      [`GET ${overviewPath(7, "email")}`]: { status: 200, body: { ...overview(7), channels: ["email"], by_channel: [{ channel: "email", created: 2, resolved: 0 }] } },
      [`GET ${overviewPath(90, "email")}`]: { status: 200, body: { ...overview(90), channels: ["email"] } },
    });
    await renderAt("/");
    const perf = await screen.findByRole("region", { name: "Performance" });
    await within(perf).findByRole("region", { name: "Performance numbers" });
    const range = within(perf).getByRole("group", { name: "Date range" });
    expect(within(range).getByRole("button", { name: "30 days" }).getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(within(range).getByRole("button", { name: "7 days" }));
    await waitFor(() => expect(within(perf).getByText(/compared with the 7 days before/)).toBeTruthy());
    await userEvent.selectOptions(within(perf).getByLabelText("Channel"), "email");
    await waitFor(() => expect(within(within(perf).getByRole("region", { name: "Volume by channel" })).getByRole("list", { name: "Channels" }).textContent).toBe("Email 2"));
    await userEvent.click(within(range).getByRole("button", { name: "90 days" }));
    const volume = await within(perf).findByText(/· weekly/);
    expect(within(volume.closest("section")!).getAllByRole("row")).toHaveLength(14);
    expect(calls.filter((c) => c.url.startsWith("/v1/analytics/overview")).map((c) => c.url)).toEqual([
      overviewPath(30, ""), overviewPath(7, ""), overviewPath(7, "email"), overviewPath(90, "email"),
    ]);
    expect(calls.find((c) => c.url.startsWith("/v1/analytics"))!.headers["tickzy-workspace"]).toBe(SIGNED_IN.workspaces[0]!.workspace_id);
  });

  it("nothing to measure shows dashes and empty charts, never zeros; pending days are announced", async () => {
    const empty = overview(30, {
      open_issues: 0, current: totals(), previous: totals(), by_channel: [], series: Array.from({ length: 30 }, (_, i) => day(i)),
      freshness: { pending_days: 2, computed_at: null },
    });
    base({ [`GET ${overviewPath(30, "")}`]: { status: 200, body: empty } });
    await renderAt("/");
    const kpis = await screen.findByRole("region", { name: "Performance numbers" });
    const card = (label: string) => within(kpis).getByText(label).closest("div")!.textContent;
    expect(card("Median first response")).toContain("—no comparison");
    expect(card("Median first response")).toContain("No first responses in this range");
    expect(card("SLA compliance")).toContain("—no comparison");
    expect(card("SLA compliance")).not.toContain("0%");
    const perf = screen.getByRole("region", { name: "Performance" });
    expect(perf.textContent).toContain("Recalculating 2 days — numbers may lag by up to a minute");
    expect(within(perf).getByText("No issues created in this range.")).toBeTruthy();
    expect(within(perf).getByText("No first responses in this range.")).toBeTruthy();
    expect(within(perf).queryByRole("list", { name: "Channels" })).toBeNull();
  });

  it("a worse period is marked as worse", async () => {
    const worse = overview(30);
    worse.previous = totals({ median_first_response_seconds: 1000, sla: { ...comp(9, 0), by_metric: totals().sla.by_metric } });
    base({ [`GET ${overviewPath(30, "")}`]: { status: 200, body: worse } });
    await renderAt("/");
    const kpis = await screen.findByRole("region", { name: "Performance numbers" });
    expect(within(kpis).getByText("↑ 50%").className).toContain("text-danger");
    expect(within(kpis).getByText("↓ 20 pts").className).toContain("text-danger");
  });

  it("Export CSV downloads the daily series of the shown range", async () => {
    base();
    const blobs: Blob[] = [];
    const create = vi.fn((b: Blob) => { blobs.push(b); return "blob:x"; });
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() }));
    let downloaded = "";
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { downloaded = this.download; });
    await renderAt("/");
    await screen.findByRole("region", { name: "Performance numbers" });
    await userEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    expect(downloaded).toBe(`tickzy-overview-2026-11-01-to-2026-11-30.csv`);
    const text = await blobs[0]!.text();
    expect(text.split("\r\n")[2]).toBe("2026-11-02,3,1,2,0,0,0,0,2,1500");
  });

  it("a failed load says so instead of showing numbers", async () => {
    base({ [`GET ${overviewPath(30, "")}`]: { status: 403, body: { error: { code: "forbidden", message: "Not allowed", request_id: "r" } } } });
    await renderAt("/");
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't load performance numbers: Not allowed");
    expect(screen.queryByRole("region", { name: "Performance numbers" })).toBeNull();
    expect((screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
