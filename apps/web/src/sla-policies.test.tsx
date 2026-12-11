import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";
import {
  checkPolicyDraft, conditionsSummary, formatTarget, moveId, newPolicyDraft, policyDraftFrom, policyDraftToBody, previewSentence, targetsSummary, type Policy, type PreviewResult,
} from "./lib/sla-policies.ts";

// T-403b: Settings › SLA policies (FR-5.2, ux-spec S10/W8): ordered list, editor, preview on recent issues.
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const SCHED = { id: "bsc_01JD0000000000000000000001", name: "London support", timezone: "Europe/London", weekly: {}, overrides: [], archived: false, updated_at: "2026-12-09T10:00:00.000Z" };
const P = (n: number, over: Partial<Policy> = {}): Policy => ({
  id: `slp_01JD000000000000000000000${n}`, name: `Policy ${n}`, position: n, enabled: true, conditions: {},
  targets: { first_response: { minutes: 240, schedule_ids: [] } }, pause_resolution_in: ["waiting_on_customer"], warn_percent: 80, archived: false,
  updated_at: "2026-12-09T10:00:00.000Z", ...over,
});
const URGENT = P(1, { name: "Urgent", conditions: { priority: ["urgent", "high"], channel: ["email"] }, targets: { first_response: { minutes: 60, schedule_ids: [SCHED.id] }, resolution: { minutes: 480, schedule_ids: [SCHED.id] } }, pause_resolution_in: ["waiting_on_customer", "blocked"] });
const DEFAULT = P(2, { name: "Default" });
const ENTERPRISE = P(3, { name: "Enterprise", conditions: { tier: ["enterprise"] }, enabled: true });

describe("SLA policy helpers", () => {
  it("round-trips a policy through the form; empty conditions are left out", () => {
    const d = policyDraftFrom(URGENT);
    expect(d.targets.first_response).toMatchObject({ on: true, amount: "1", unit: "hours" });
    expect(d.targets.next_response.on).toBe(false);
    expect(policyDraftToBody(d)).toEqual({
      name: "Urgent", enabled: true, conditions: { priority: ["urgent", "high"], channel: ["email"] },
      targets: { first_response: { minutes: 60, schedule_ids: [SCHED.id] }, resolution: { minutes: 480, schedule_ids: [SCHED.id] } },
      pause_resolution_in: ["waiting_on_customer", "blocked"], warn_percent: 80,
    });
    // Pause statuses in lifecycle order, whatever order they were ticked in.
    expect(policyDraftToBody({ ...d, pause: ["blocked", "triage"] }).pause_resolution_in).toEqual(["triage", "blocked"]);
    expect(policyDraftToBody({ ...d, tiers: " enterprise, growth ,enterprise,", priority: [] }).conditions).toEqual({ channel: ["email"], tier: ["enterprise", "growth"] });
    expect(policyDraftFrom(P(4, { targets: { follow_up: { minutes: 90, schedule_ids: [] } } })).targets.follow_up).toMatchObject({ amount: "90", unit: "minutes" });
  });

  it("checks the draft with the API's limits, in plain words", () => {
    const d = newPolicyDraft();
    expect(checkPolicyDraft(d)).toEqual(["Give the policy a name."]);
    expect(policyDraftToBody(d).targets).toEqual({ first_response: { minutes: 240, schedule_ids: [] }, resolution: { minutes: 2880, schedule_ids: [] } });
    const off = { ...d, name: "x", targets: Object.fromEntries(Object.entries(d.targets).map(([k, t]) => [k, { ...t, on: false }])) as typeof d.targets };
    expect(checkPolicyDraft(off)).toEqual(["Turn on at least one target."]);
    const bad = { ...d, name: "x", warn: "40", targets: { ...d.targets, first_response: { ...d.targets.first_response, amount: "0" }, resolution: { ...d.targets.resolution, amount: "1.5", unit: "minutes" as const } } };
    expect(checkPolicyDraft(bad)).toEqual(["First response: at least 1 minute.", "Resolution: use whole minutes.", "Warn at a whole percentage from 50 to 99."]);
    expect(checkPolicyDraft({ ...d, name: "x", targets: { ...d.targets, first_response: { ...d.targets.first_response, amount: "1.5" } } })).toEqual([]); // 1.5 h = 90 min
    expect(checkPolicyDraft({ ...d, name: "x", targets: { ...d.targets, first_response: { ...d.targets.first_response, amount: "9000" } } })).toEqual(["First response: at most 366 days."]);
    expect(checkPolicyDraft({ ...d, name: "x", targets: { ...d.targets, first_response: { ...d.targets.first_response, amount: "" } } })).toEqual(["First response: enter a number."]);
  });

  it("summarises conditions, targets and order moves", () => {
    expect(conditionsSummary({})).toBe("Every issue");
    expect(conditionsSummary(URGENT.conditions)).toBe("Priority Urgent or High · Channel Email");
    expect(conditionsSummary({ tier: ["a", "b", "c"], account_ids: ["acc_1"] })).toBe("Tier a, b or c · 1 account");
    const name = (id: string) => (id === SCHED.id ? SCHED.name : undefined);
    expect(targetsSummary(URGENT, name)).toBe("First response 1 h · Resolution 8 h · London support");
    expect(targetsSummary(DEFAULT, name)).toBe("First response 4 h · around the clock");
    expect(targetsSummary({ targets: { first_response: { minutes: 90, schedule_ids: [] }, resolution: { minutes: 45, schedule_ids: ["bsc_x"] } } }, name))
      .toBe("First response 1 h 30 min · Resolution 45 min · schedules differ per target");
    expect(formatTarget(2880)).toBe("48 h");
    expect(moveId(["a", "b", "c"], "c", 0)).toEqual(["c", "a", "b"]);
    expect(moveId(["a", "b", "c"], "a", 1)).toEqual(["b", "a", "c"]);
    expect(moveId(["a", "b", "c"], "a", 9)).toEqual(["b", "c", "a"]);
    expect(moveId(["a", "b", "c"], "c", -1)).toEqual(["c", "a", "b"]);
    expect(previewSentence({ issues: 0, matched: 0, other_policy: 0, no_policy: 0, met: 0, missed: 0, running: 0 })).toBe("There are no issues yet to preview on.");
    expect(previewSentence({ issues: 50, matched: 12, other_policy: 30, no_policy: 8, met: 8, missed: 3, running: 1 }))
      .toBe("Of the latest 50 issues, this policy would apply to 12. 8 met every target, 3 missed at least one, 1 still running.");
  });
});

const base = {
  "GET /v1/auth/session": { status: 200, body: SIGNED_IN },
  "GET /v1/notifications?limit=30": { status: 200, body: { data: [], unread_count: 0, next_cursor: null } },
  "GET /v1/business-schedules": { status: 200, body: { data: [SCHED] } },
};

describe("Settings › SLA policies", () => {
  it("lists policies in order with summaries; warns when a catch-all hides later ones; reorders with Move up", async () => {
    let order = [URGENT, DEFAULT, ENTERPRISE];
    const calls = mockApi({
      ...base,
      "GET /v1/sla/policies": () => ({ status: 200, body: { data: order } }),
      "POST /v1/sla/policies/reorder": (_u, init) => {
        const ids = JSON.parse(String(init.body)).ids as string[];
        order = ids.map((id) => [URGENT, DEFAULT, ENTERPRISE].find((p) => p.id === id)!);
        return { status: 200, body: { data: order } };
      },
    });
    await renderAt("/settings/sla-policies");
    const list = await screen.findByRole("list", { name: "Policies in evaluation order" });
    const rows = () => within(list).getAllByRole("listitem").filter((li) => li.parentElement === list);
    expect(rows().map((r) => within(r).getByRole("heading").textContent)).toEqual(["Urgent", "Default", "Enterprise"]);
    expect(within(rows()[0]!).getByText("Priority Urgent or High · Channel Email")).toBeTruthy();
    expect(within(rows()[0]!).getByText("First response 1 h · Resolution 8 h · London support")).toBeTruthy();
    expect(within(rows()[0]!).getByText("Resolution pauses in Waiting on customer or Blocked · warn at 80%")).toBeTruthy();
    expect(within(rows()[2]!).getByText(/Never applies: “Default” above it matches every issue/)).toBeTruthy();
    expect(within(rows()[1]!).queryByText(/Never applies/)).toBeNull();
    expect((screen.getByRole("button", { name: "Move up Urgent" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("link", { name: "SLA policies" }).getAttribute("aria-current")).toBe("page");
    const main = screen.getByRole("heading", { name: "SLA policies", level: 2 }).closest("div")!.parentElement!.parentElement!;
    expect((await axe.run(main)).violations).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Move up Enterprise" }));
    expect(await screen.findByText("Enterprise moved to position 2.")).toBeTruthy();
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ ids: [URGENT.id, ENTERPRISE.id, DEFAULT.id] });
    await waitFor(() => expect(rows().map((r) => within(r).getByRole("heading").textContent)).toEqual(["Urgent", "Enterprise", "Default"]));
    expect(screen.queryByText(/Never applies/)).toBeNull();
  });

  it("enables/disables and archives a policy", async () => {
    const calls = mockApi({
      ...base,
      "GET /v1/sla/policies": { status: 200, body: { data: [DEFAULT] } },
      [`PATCH /v1/sla/policies/${DEFAULT.id}`]: (_u, init) => ({ status: 200, body: { ...DEFAULT, ...JSON.parse(String(init.body)) } }),
    });
    await renderAt("/settings/sla-policies");
    fireEvent.click(await screen.findByRole("button", { name: "Disable Default" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ enabled: false }]));
    fireEvent.click(screen.getByRole("button", { name: "Archive Default" }));
    expect(screen.getByText(/Clocks already running on issues keep their deadlines/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Archive policy" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ enabled: false }, { archived: true }]));
  });

  it("is for admins only; the empty state explains what no policy means", async () => {
    const calls = mockApi({ ...base, "GET /v1/auth/session": { status: 200, body: { ...SIGNED_IN, workspaces: [{ ...SIGNED_IN.workspaces[0]!, role: "agent" }] } } });
    await renderAt("/settings/sla-policies");
    expect(await screen.findByText("Only admins can change SLA policies.")).toBeTruthy();
    expect(calls.some((c) => c.url.startsWith("/v1/sla"))).toBe(false);
    cleanup();
    mockApi({ ...base, "GET /v1/sla/policies": { status: 200, body: { data: [] } }, "GET /v1/business-schedules": { status: 200, body: { data: [] } } });
    await renderAt("/settings/sla-policies");
    expect(await screen.findByText(/issues have no SLA targets/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Set business hours" })).toBeTruthy();
  });

  it("creates a policy at a chosen position after previewing it on recent issues", async () => {
    const preview: PreviewResult = {
      position: 0,
      summary: { issues: 3, matched: 2, other_policy: 1, no_policy: 0, met: 1, missed: 1, running: 0 },
      data: [
        { id: "iss_1", key: "ACME-3", title: "Export fails", priority: "high", channel: "email", status_category: "waiting_on_customer", created_at: "2026-12-08T09:00:00.000Z",
          account: { id: "acc_1", name: "Globex", tier: "enterprise" }, match: { kind: "draft" },
          outcomes: [{ metric: "first_response", outcome: "missed", due_at: "2026-12-08T10:00:00.000Z", finished_at: "2026-12-08T10:00:00.000Z", timers: 1, missed: 1 }] },
        { id: "iss_2", key: "ACME-2", title: "Login loop", priority: "high", channel: "email", status_category: "resolved", created_at: "2026-12-07T09:00:00.000Z",
          account: null, match: { kind: "draft" }, outcomes: [{ metric: "first_response", outcome: "met", due_at: null, finished_at: "2026-12-07T09:20:00.000Z", timers: 1, missed: 0 }] },
        { id: "iss_3", key: "ACME-1", title: "Slack question", priority: "normal", channel: "slack", status_category: "triage", created_at: "2026-12-06T09:00:00.000Z",
          account: null, match: { kind: "policy", id: DEFAULT.id, name: "Default" }, outcomes: [] },
      ],
    };
    let created: Record<string, unknown> | null = null;
    const NEW_ID = "slp_01JD0000000000000000000009";
    const calls = mockApi({
      ...base,
      "GET /v1/sla/policies": () => ({ status: 200, body: { data: created ? [{ ...P(9), ...created, id: NEW_ID }, DEFAULT] : [DEFAULT] } }),
      "POST /v1/sla/policies/preview": { status: 200, body: preview },
      "POST /v1/sla/policies": (_u, init) => { created = JSON.parse(String(init.body)); return { status: 201, body: { ...P(9), ...created, id: NEW_ID, position: 1 } }; },
      "POST /v1/sla/policies/reorder": { status: 200, body: { data: [] } },
    });
    const { router } = await renderAt("/settings/sla-policies");
    fireEvent.click(await screen.findByRole("link", { name: "New policy" }));
    await screen.findByRole("heading", { name: "New policy", level: 2 });
    expect(router.state.location.search).toEqual({ policy: "new" });
    // The only schedule is preselected; first response 4 h and resolution 48 h on.
    expect((screen.getByRole("checkbox", { name: "First response" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("spinbutton", { name: "First response target" }) as HTMLInputElement).value).toBe("4");
    const counts = within(screen.getByRole("group", { name: "First response: counts during" }));
    expect((counts.getByRole("checkbox", { name: "London support" }) as HTMLInputElement).checked).toBe(true);
    // Saving without a name lists the problem and sends nothing.
    fireEvent.click(screen.getByRole("button", { name: "Create policy" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Give the policy a name.");

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Priority email" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "High" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Email" }));
    fireEvent.change(screen.getByRole("spinbutton", { name: "First response target" }), { target: { value: "60" } });
    fireEvent.change(screen.getByRole("combobox", { name: "First response unit" }), { target: { value: "minutes" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Next response" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Resolution" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Blocked" }));
    fireEvent.change(screen.getByRole("combobox", { name: /Position/ }), { target: { value: "0" } });

    const panel = screen.getByRole("complementary", { name: "Preview on recent issues" });
    fireEvent.click(within(panel).getByRole("button", { name: "Run preview" }));
    expect(await within(panel).findByText("Of the latest 3 issues, this policy would apply to 2. 1 met every target, 1 missed at least one.")).toBeTruthy();
    const taken = within(panel).getByRole("list", { name: "Issues this policy would take" });
    expect(within(taken).getByRole("link", { name: "ACME-3" })).toBeTruthy();
    expect(within(taken).getByText(/First response: Missed · was due/)).toBeTruthy();
    expect(within(taken).getByText(/First response: Met/)).toBeTruthy();
    expect(within(panel).getByText("1 other issue: 1 to another policy, 0 to none")).toBeTruthy();
    const req = calls.find((c) => c.url === "/v1/sla/policies/preview")!;
    expect(req.body).toEqual({
      position: 0,
      policy: {
        name: "Priority email", enabled: true, conditions: { priority: ["high"], channel: ["email"] },
        targets: { first_response: { minutes: 60, schedule_ids: [SCHED.id] }, next_response: { minutes: 480, schedule_ids: [SCHED.id] } },
        pause_resolution_in: ["waiting_on_customer", "blocked"], warn_percent: 80,
      },
    });
    // Changing the form marks the result stale.
    fireEvent.change(screen.getByRole("spinbutton", { name: /Warn when/ }), { target: { value: "90" } });
    expect(within(panel).getByText(/The policy changed since this preview/)).toBeTruthy();
    expect((await axe.run(screen.getByRole("heading", { name: "New policy" }).closest("div")!.parentElement!)).violations).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Create policy" }));
    await screen.findByRole("heading", { name: "Priority email", level: 3 });
    expect(calls.find((c) => c.method === "POST" && c.url === "/v1/sla/policies")!.body).toMatchObject({ name: "Priority email", warn_percent: 90 });
    // Created last by the API, then moved to the chosen first place.
    expect(calls.find((c) => c.url === "/v1/sla/policies/reorder")!.body).toEqual({ ids: [NEW_ID, DEFAULT.id] });
    expect(router.state.location.search).toEqual({});
  });

  it("edits a policy (preview replaces it in place) and says so for an unknown id", async () => {
    const calls = mockApi({
      ...base,
      "GET /v1/sla/policies": { status: 200, body: { data: [URGENT, DEFAULT] } },
      "POST /v1/sla/policies/preview": { status: 200, body: { position: 1, summary: { issues: 0, matched: 0, other_policy: 0, no_policy: 0, met: 0, missed: 0, running: 0 }, data: [] } },
      [`PATCH /v1/sla/policies/${DEFAULT.id}`]: (_u, init) => ({ status: 200, body: { ...DEFAULT, ...JSON.parse(String(init.body)) } }),
    });
    await renderAt(`/settings/sla-policies?policy=${DEFAULT.id}`);
    await screen.findByRole("heading", { name: "Edit Default", level: 2 });
    const save = screen.getByRole("button", { name: "Save policy" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect((screen.getByRole("combobox", { name: /Position/ }) as HTMLSelectElement).value).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "Run preview" }));
    expect(await screen.findByText("There are no issues yet to preview on.")).toBeTruthy();
    expect(calls.find((c) => c.url === "/v1/sla/policies/preview")!.body).toMatchObject({ replaces: DEFAULT.id, position: 1 });
    fireEvent.change(screen.getByRole("textbox", { name: /^Account tier/ }), { target: { value: "growth" } });
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    fireEvent.click(save);
    await screen.findByRole("heading", { name: "Default", level: 3 });
    expect(calls.find((c) => c.method === "PATCH")!.body).toMatchObject({ conditions: { tier: ["growth"] } });
    expect(calls.some((c) => c.url === "/v1/sla/policies/reorder")).toBe(false); // position unchanged
    cleanup();
    mockApi({ ...base, "GET /v1/sla/policies": { status: 200, body: { data: [] } } });
    await renderAt("/settings/sla-policies?policy=slp_01JD0000000000000000000099");
    expect(await screen.findByText("This policy doesn't exist or was archived.")).toBeTruthy();
  });
});
