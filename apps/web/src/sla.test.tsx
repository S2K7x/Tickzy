import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";
import { formatLeft, SlaPill, SlaTimers } from "./components/sla-ui.tsx";
import type { Issue, IssueSla } from "./lib/issues.ts";

// T-402b-1: SLA pills in the queue, SLA timers in the details pane, the Breaching view and the SLA-due sort.
const NOW = Date.parse("2026-12-07T10:00:00Z");
const iso = (ms: number) => new Date(NOW + ms).toISOString();
const M = 60_000;
const timer = (over: Partial<IssueSla>): IssueSla => ({
  metric: "first_response", state: "running", due_at: iso(45 * M), warn_at: iso(30 * M), warned: false, started_at: iso(-15 * M),
  finished_at: null, target_minutes: 60, consumed_ms: 0, ...over,
});
const ISSUE = {
  id: "iss_1", key: "ACME-12", number: 12, title: "CSV export times out", status: { category: "waiting_on_us", id: "sts_1", name: "Open" },
  priority: "high", assignee: null, team_id: null, account: { id: "acc_1", name: "Globex", tier: "Enterprise" }, requester: null,
  channel: "email", product_area: null, labels: [], fields: {}, sla: [] as IssueSla[],
  first_response_at: null, resolved_at: null, created_at: iso(-15 * M), updated_at: iso(-M), version: 1,
};
const issue = (sla: IssueSla[], over: Partial<Issue> = {}) => ({ ...ISSUE, sla, ...over }) as unknown as Issue;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("SLA pill", () => {
  it("says what is due and when; tone follows urgency but text always carries it", () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const { rerender, container } = render(<SlaPill issue={issue([])} />);
    expect(container.textContent).toBe(""); // no SLA: no pill, nothing invented
    rerender(<SlaPill issue={issue([timer({}), timer({ metric: "resolution", due_at: iso(26 * 60 * M) })])} />);
    expect(screen.getByLabelText("SLA first response due in 45m").textContent).toBe("Due in 45m");
    rerender(<SlaPill issue={issue([timer({ warned: true, due_at: iso(9 * M) })])} />);
    const risk = screen.getByLabelText("SLA first response due in 9m, at risk");
    expect(risk.className).toContain("text-warn");
    rerender(<SlaPill issue={issue([timer({ due_at: iso(-3 * M) })])} />);
    expect(screen.getByText("Overdue 3m")).toBeTruthy();
    rerender(<SlaPill issue={issue([timer({ metric: "resolution", due_at: iso(5 * 60 * M) }), timer({ state: "breached", due_at: null, finished_at: iso(-M), warned: true })])} />);
    expect(screen.getByLabelText("SLA breached: first response").textContent).toBe("Breached · first response");
    // Once the team has answered, a first-response breach is history: the next deadline shows instead.
    rerender(<SlaPill issue={issue([timer({ metric: "resolution", due_at: iso(5 * 60 * M) }), timer({ state: "breached", due_at: null, finished_at: iso(-M) })], { first_response_at: iso(0) })} />);
    expect(screen.getByText("Due in 5h")).toBeTruthy();
    rerender(<SlaPill issue={issue([timer({ metric: "resolution", state: "paused", due_at: null, warn_at: null })], { status: { category: "waiting_on_customer", id: "s", name: "Waiting" } })} />);
    expect(screen.getByText("SLA paused")).toBeTruthy();
  });

  it("formats time left compactly", () => {
    expect([formatLeft(30_000), formatLeft(45 * M), formatLeft(60 * M), formatLeft(200 * M), formatLeft(-90 * M), formatLeft(52 * 60 * M), formatLeft(48 * 60 * M)])
      .toEqual(["1m", "45m", "1h", "3h 20m", "1h 30m", "2d 4h", "2d"]);
  });
});

describe("SLA timers in the details pane", () => {
  it("lists every metric with its state and deadline, and is accessible", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const { container } = render(<SlaTimers issue={issue([
      timer({ state: "achieved", due_at: null, warn_at: null, finished_at: iso(-5 * M) }),
      timer({ metric: "next_response", state: "breached", due_at: null, warn_at: null, finished_at: iso(-2 * M) }),
      timer({ metric: "follow_up", state: "paused", due_at: null, warn_at: null, target_minutes: 240, consumed_ms: 60 * M }),
      timer({ metric: "resolution", warned: true, due_at: iso(20 * M) }),
    ])} />);
    const box = screen.getByRole("region", { name: "SLA" });
    const items = within(box).getAllByRole("listitem").map((li) => li.textContent);
    expect(items[0]).toMatch(/^First responseMet/);
    expect(items[1]).toMatch(/^Next responseBreached/);
    expect(items[2]).toBe("Follow-upPaused3h left when it resumes");
    expect(items[3]).toMatch(/^ResolutionRunning · at riskdue in 20m · /);
    expect((await axe.run(container)).violations).toEqual([]);
    cleanup();
    expect(render(<SlaTimers issue={issue([])} />).container.textContent).toBe("");
  });
});

describe("Breaching view and SLA-due sort", () => {
  it("the inbox opens sorted by SLA due; the Breaching tab asks for breaching issues and shows its count", async () => {
    const breaching = { ...ISSUE, sla: [timer({ state: "breached", due_at: null, finished_at: new Date(Date.now() - M).toISOString() })] };
    const calls = mockApi({
      "GET /v1/auth/session": { status: 200, body: SIGNED_IN },
      "GET /v1/issues?status=triage,waiting_on_us,waiting_on_customer,blocked&sort=sla&limit=50": { status: 200, body: { data: [breaching], next_cursor: null } },
      "GET /v1/issues?status=triage,waiting_on_us,waiting_on_customer,blocked&sla=breaching&sort=sla&limit=50": { status: 200, body: { data: [breaching], next_cursor: null } },
      "GET /v1/issues/stats": { status: 200, body: { counts: { open: 4, waiting_on_us: 3, waiting_on_customer: 1, mine: 0, unassigned: 4, breaching: 1, done: 0 }, kpis: {}, series: [] } },
      "GET /v1/members": { status: 200, body: { data: [] } },
      "GET /v1/views": { status: 200, body: { data: [] } },
    });
    const { router } = await renderAt("/inbox");
    const queue = await screen.findByRole("region", { name: "Issue queue" });
    expect(await within(queue).findByText("Breached · first response")).toBeTruthy();
    expect((screen.getByRole("combobox", { name: "Sort issues" }) as HTMLSelectElement).value).toBe("sla");
    const tab = await screen.findByRole("link", { name: /Breaching/ });
    expect(tab.textContent).toContain("1");
    tab.click();
    await vi.waitFor(() => expect(calls.some((c) => c.url.includes("sla=breaching"))).toBe(true));
    expect(router.state.location.search).toMatchObject({ view: "breaching" });
  });
});
