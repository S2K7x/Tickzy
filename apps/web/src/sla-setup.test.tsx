import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";
import { checkSetupDraft, newSetupDraft, setupBody, SLA_TEMPLATES, templateSummary, templateValues } from "./lib/sla-setup.ts";

// T-403b-2: onboarding step 5 (UX S11) — business hours + a default SLA policy from a template, previewed, saved in one go.
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

const FRI_4PM_LONDON = Date.parse("2026-12-11T16:00:00Z");
const nine2five = [{ start: "09:00", end: "17:00" }];
const WEEKLY = { mon: nine2five, tue: nine2five, wed: nine2five, thu: nine2five, fri: nine2five, sat: [], sun: [] };

describe("SLA setup helpers", () => {
  it("builds the request from a template: Mon–Fri 09:00–17:00 in the zone, targets in minutes, business hours per template", () => {
    const d = newSetupDraft(SLA_TEMPLATES[0], "Europe/London");
    expect(checkSetupDraft(d).problems).toEqual([]);
    expect(setupBody(d)).toEqual({
      schedule: { name: "Business hours", timezone: "Europe/London", weekly: WEEKLY, overrides: [] },
      policy: { name: "Default", targets: {
        first_response: { minutes: 240, business_hours: true }, next_response: { minutes: 480, business_hours: true }, resolution: { minutes: 1440, business_hours: true },
      } },
    });
    const always = { ...d, ...templateValues(SLA_TEMPLATES[2]!), closes: "00:00", targets: { first_response: "0.5", next_response: "", resolution: "24" } };
    expect(setupBody(always).policy.targets).toEqual({ first_response: { minutes: 30, business_hours: false }, resolution: { minutes: 1440, business_hours: false } });
    expect(setupBody(always).schedule.weekly.mon).toEqual([{ start: "09:00", end: "24:00" }]);
    expect(templateSummary(SLA_TEMPLATES[1]!)).toBe("First response 1 h · Next response 4 h · Resolution 8 h, in business hours");
  });

  it("explains problems in plain words", () => {
    const d = newSetupDraft(SLA_TEMPLATES[0], "UTC");
    expect(checkSetupDraft({ ...d, days: [], scheduleName: " ", policyName: "", targets: { first_response: "", next_response: "", resolution: "" } }).problems).toEqual([
      "Give the business hours a name.", "Choose at least one open day.", "Give the policy a name.", "Set at least one target.",
    ]);
    expect(checkSetupDraft({ ...d, opens: "17:00", closes: "09:00", targets: { first_response: "soon", next_response: "0.001", resolution: "9000" } }).problems).toEqual([
      "Opening hours: start must be before end.", "First response: enter a number of hours.", "Next response: use whole minutes (for example 0.5 for 30 minutes).", "Resolution: at most 366 days.",
    ]);
    expect(checkSetupDraft({ ...d, opens: "17:00", closes: "09:00" }).schedule).toBeNull();
  });
});

const base = {
  "GET /v1/auth/session": { status: 200, body: SIGNED_IN },
  "GET /v1/notifications?limit=30": { status: 200, body: { data: [], unread_count: 0, next_cursor: null } },
  "GET /v1/channels/slack": { status: 200, body: { configured: true, connection: null } },
  "GET /v1/channels/email/addresses": { status: 200, body: { inbound_domain: "in.tickzy.test", data: [] } },
  "GET /v1/members": { status: 200, body: { data: [] } },
  "GET /v1/invitations": { status: 200, body: { data: [] } },
};
const SCHEDULE = { id: "bsc_01JD0000000000000000000001", name: "Business hours", timezone: "Europe/London", weekly: WEEKLY, overrides: [], archived: false, updated_at: "2026-12-11T16:00:00Z" };
const POLICY = {
  id: "slp_01JD0000000000000000000001", name: "Default", position: 0, enabled: true, conditions: {}, pause_resolution_in: ["waiting_on_customer"], warn_percent: 80,
  targets: { first_response: { minutes: 60, schedule_ids: [SCHEDULE.id] }, next_response: { minutes: 240, schedule_ids: [SCHEDULE.id] }, resolution: { minutes: 480, schedule_ids: [SCHEDULE.id] } },
  archived: false, updated_at: "2026-12-11T16:00:00Z",
};
const PREVIEW = {
  position: 0, summary: { issues: 2, matched: 2, other_policy: 0, no_policy: 0, met: 1, missed: 1, running: 0 },
  data: [
    { id: "iss_1", key: "ACME-2", title: "Login broken", priority: "normal", channel: "email", status_category: "resolved", created_at: "2026-12-10T10:00:00Z", account: null, match: { kind: "draft" },
      outcomes: [{ metric: "first_response", outcome: "met", due_at: null, finished_at: "2026-12-10T10:30:00Z", timers: 1, missed: 0 }] },
    { id: "iss_2", key: "ACME-1", title: "Invoice question", priority: "normal", channel: "slack", status_category: "waiting_on_us", created_at: "2026-12-09T10:00:00Z", account: null, match: { kind: "draft" },
      outcomes: [{ metric: "first_response", outcome: "missed", due_at: "2026-12-09T11:00:00Z", finished_at: null, timers: 1, missed: 1 }] },
  ],
};

describe("Setup › Business hours and SLAs (/setup?step=sla)", () => {
  it("starts from a template, previews both parts, saves them in one request, then shows what is on", async () => {
    vi.useFakeTimers({ now: FRI_4PM_LONDON, toFake: ["Date"] });
    let saved = false;
    const calls = mockApi({
      ...base,
      "GET /v1/sla/policies": () => ({ status: 200, body: { data: saved ? [POLICY] : [] } }),
      "GET /v1/business-schedules": () => ({ status: 200, body: { data: saved ? [SCHEDULE] : [] } }),
      "POST /v1/sla/setup/preview": { status: 200, body: PREVIEW },
      "POST /v1/sla/setup": () => { saved = true; return { status: 201, body: { schedule: SCHEDULE, policy: POLICY } }; },
    } as never);
    await renderAt("/setup?step=sla");
    expect(await screen.findByRole("heading", { name: "Business hours and SLAs" })).toBeTruthy();
    const steps = screen.getByRole("navigation", { name: "Setup steps" });
    expect(within(steps).getByRole("link", { current: "page" }).textContent).toContain("Set business hours and SLAs");
    expect((screen.getByRole("radio", { name: "Standard" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Saturday" }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("textbox", { name: "First response" }) as HTMLInputElement).value).toBe("4");

    // Fast: shorter targets, still in business hours. Around the clock: business hours off.
    fireEvent.click(screen.getByRole("radio", { name: "Fast" }));
    expect((screen.getByRole("textbox", { name: "First response" }) as HTMLInputElement).value).toBe("1");
    expect((screen.getByRole("textbox", { name: "Resolution" }) as HTMLInputElement).value).toBe("8");
    fireEvent.click(screen.getByRole("radio", { name: "Around the clock" }));
    expect((screen.getByRole("checkbox", { name: /Count only during business hours/ }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole("radio", { name: "Fast" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Time zone" }), { target: { value: "Europe/London" } });

    // The schedule preview uses the shared engine: Friday 16:00 in London is open, closes at 17:00.
    const hours = screen.getByRole("complementary", { name: "Preview" });
    expect(within(hours).getByText("Open now")).toBeTruthy();
    expect(within(hours).getByText(/Closes Fri 11 Dec, 17:00/)).toBeTruthy();

    // The policy preview runs on the server with exactly what would be saved.
    const recent = screen.getByRole("complementary", { name: "Preview on recent issues" });
    fireEvent.click(within(recent).getByRole("button", { name: "Run preview" }));
    expect(await within(recent).findByText("Of the latest 2 issues, this policy would apply to 2. 1 met every target, 1 missed at least one.")).toBeTruthy();
    const body = {
      schedule: { name: "Business hours", timezone: "Europe/London", weekly: WEEKLY, overrides: [] },
      policy: { name: "Default", targets: {
        first_response: { minutes: 60, business_hours: true }, next_response: { minutes: 240, business_hours: true }, resolution: { minutes: 480, business_hours: true },
      } },
    };
    expect(calls.find((c) => c.url === "/v1/sla/setup/preview")?.body).toEqual(body);
    fireEvent.change(screen.getByRole("textbox", { name: "Resolution" }), { target: { value: "9" } });
    expect(within(recent).getByText("The template changed since this preview. Run it again to update.")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Resolution" }), { target: { value: "8" } });

    const main = screen.getByRole("heading", { name: "Business hours and SLAs" }).closest("div")!.parentElement!;
    expect((await axe.run(main)).violations).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Save business hours and SLA" }));
    expect(await screen.findByRole("heading", { name: "SLAs are on" })).toBeTruthy();
    expect(calls.filter((c) => c.url === "/v1/sla/setup" && c.method === "POST").map((c) => c.body)).toEqual([body]);
    const inUse = screen.getByRole("list", { name: "SLA policies in use" });
    expect(within(inUse).getByText("Every issue")).toBeTruthy();
    expect(within(inUse).getByText("First response 1 h · Next response 4 h · Resolution 8 h · Business hours")).toBeTruthy();
    expect(screen.getByRole("list", { name: "Business hours" }).textContent).toContain("Mon–Fri 09:00–17:00 · Sat–Sun closed");
    await waitFor(() => expect(within(steps).getAllByText("Done")).toHaveLength(1));
    expect(screen.getByRole("link", { name: "Finish setup" })).toBeTruthy();
    expect((await axe.run(screen.getByRole("heading", { name: "SLAs are on" }).closest("section")!)).violations).toEqual([]);
  });

  it("lists problems instead of saving, and shows the server's refusal", async () => {
    const calls = mockApi({
      ...base,
      "GET /v1/sla/policies": { status: 200, body: { data: [{ ...POLICY, enabled: false }] } },
      "GET /v1/business-schedules": { status: 200, body: { data: [] } },
      "POST /v1/sla/setup": { status: 409, body: { error: { code: "conflict", message: 'A policy named "Default" already exists', request_id: "req_1" } } },
    } as never);
    await renderAt("/setup?step=sla");
    expect(await screen.findByText(/This workspace has 1 SLA policy, none of them switched on/)).toBeTruthy();
    // A disabled policy times nothing: step 5 is not done.
    const step5 = within(screen.getByRole("navigation", { name: "Setup steps" })).getByRole("link", { name: /Set business hours and SLAs/ });
    await waitFor(() => expect(step5.textContent).toContain("Not done yet"));
    for (const day of ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]) fireEvent.click(screen.getByRole("checkbox", { name: day }));
    fireEvent.change(screen.getByRole("textbox", { name: "Policy name" }), { target: { value: " " } });
    fireEvent.click(screen.getByRole("button", { name: "Save business hours and SLA" }));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Choose at least one open day.")).toBeTruthy();
    expect(within(alert).getByText("Give the policy a name.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Run preview" })).toHaveProperty("disabled", true);
    expect(calls.some((c) => c.url === "/v1/sla/setup")).toBe(false);

    fireEvent.click(screen.getByRole("checkbox", { name: "Monday" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Policy name" }), { target: { value: "Default" } });
    fireEvent.click(screen.getByRole("button", { name: "Save business hours and SLA" }));
    expect(await screen.findByText('A policy named "Default" already exists')).toBeTruthy();
    expect(calls.find((c) => c.url === "/v1/sla/setup")?.body).toMatchObject({ schedule: { weekly: { mon: nine2five, tue: [] } } });
  });
});

describe("Overview setup checklist — step 5", () => {
  const zero = { counts: { open: 0, done: 0 }, kpis: { new_today: 0, new_yesterday: 0, waiting_on_us: 0, avg_wait_seconds: null, waiting_on_customer: 0, resolved_7d: 0, resolved_prev_7d: 0, median_first_response_seconds_7d: null },
    series: [] };
  it("links to the SLA step until an enabled policy exists, then marks it done", async () => {
    mockApi({ ...base, "GET /v1/issues/stats": { status: 200, body: zero }, "GET /v1/sla/policies": { status: 200, body: { data: [{ ...POLICY, enabled: false }] } } } as never);
    await renderAt("/");
    let setup = await screen.findByRole("region", { name: "Set up your workspace" });
    const link = await within(setup).findByRole("link", { name: "Set business hours and SLAs →" });
    expect(link.getAttribute("href")).toBe("/setup?step=sla");
    cleanup();
    mockApi({ ...base, "GET /v1/issues/stats": { status: 200, body: zero }, "GET /v1/sla/policies": { status: 200, body: { data: [POLICY] } } } as never);
    await renderAt("/");
    setup = await screen.findByRole("region", { name: "Set up your workspace" });
    const step = (await within(setup).findByRole("heading", { name: "Set business hours and SLAs" })).parentElement!;
    await waitFor(() => expect(within(step).getByText("Done")).toBeTruthy());
    expect(within(setup).queryByRole("link", { name: "Set business hours and SLAs →" })).toBeNull();
  });
});
