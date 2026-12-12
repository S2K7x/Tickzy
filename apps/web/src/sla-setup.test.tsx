import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";
import { checkTemplate, newSlaTemplate, templatePolicy, templateSchedule } from "./lib/sla-template.ts";
import { draftToBody, previewSchedule } from "./lib/business-hours.ts";
import { policyDraftToBody } from "./lib/sla-policies.ts";

// T-403b-2 (UX S11 step 5, FR-5.1/5.2): business hours and a default SLA in one go, previewed with the shared engine.
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

const BSC = "bsc_01JD0000000000000000000001";
const session = { "GET /v1/auth/session": { status: 200, body: SIGNED_IN } };
const setupStatus = {
  "GET /v1/channels/slack": { status: 200, body: { configured: true, connection: null } },
  "GET /v1/channels/email/addresses": { status: 200, body: { inbound_domain: "in.tickzy.test", data: [] } },
  "GET /v1/members": { status: 200, body: { data: [] } },
  "GET /v1/invitations": { status: 200, body: { data: [] } },
};
const POLICY = {
  id: "slp_1", name: "Standard", position: 0, enabled: true, conditions: {}, archived: false, updated_at: "", warn_percent: 80, pause_resolution_in: ["waiting_on_customer"],
  targets: { first_response: { minutes: 240, schedule_ids: [BSC] }, resolution: { minutes: 1440, schedule_ids: [BSC] } },
};
const SCHEDULE = { id: BSC, name: "Support hours", timezone: "Europe/London", weekly: {}, overrides: [], archived: false, updated_at: "" };

describe("SLA template helpers", () => {
  it("is Mon–Fri 09:00–17:00 in the given zone with first response 4 h and resolution 24 h, counted in that schedule", () => {
    const t = newSlaTemplate("Europe/London");
    const schedule = draftToBody(templateSchedule(t));
    expect(schedule).toEqual({
      name: "Support hours", timezone: "Europe/London", overrides: [],
      weekly: { mon: [{ start: "09:00", end: "17:00" }], tue: [{ start: "09:00", end: "17:00" }], wed: [{ start: "09:00", end: "17:00" }],
        thu: [{ start: "09:00", end: "17:00" }], fri: [{ start: "09:00", end: "17:00" }], sat: [], sun: [] },
    });
    expect(policyDraftToBody(templatePolicy(t, BSC))).toEqual({
      name: "Standard", enabled: true, conditions: {},
      targets: { first_response: { minutes: 240, schedule_ids: [BSC] }, resolution: { minutes: 1440, schedule_ids: [BSC] } },
      pause_resolution_in: ["waiting_on_customer"], warn_percent: 80,
    });
    expect(checkTemplate(t).problems).toEqual([]);
  });

  it("previews the template's own targets with the shared engine (Friday 16:00 → due Monday)", () => {
    const t = newSlaTemplate("Europe/London");
    const { definition, targets } = checkTemplate(t);
    expect(targets).toEqual([{ label: "First response (4 business hours)", minutes: 240 }, { label: "Resolution (24 business hours)", minutes: 1440 }]);
    const p = previewSchedule(definition!, Date.parse("2026-12-11T16:00:00Z"), targets);
    expect(p.examples.map((e) => new Date(e.due!).toISOString())).toEqual(["2026-12-14T12:00:00.000Z", "2026-12-16T16:00:00.000Z"]);
  });

  it("midnight closing and half hours; problems in plain words", () => {
    const t = { ...newSlaTemplate("UTC"), end: "00:00", firstResponseHours: "1.5", days: ["sat" as const] };
    expect(draftToBody(templateSchedule(t)).weekly.sat).toEqual([{ start: "09:00", end: "24:00" }]);
    expect(policyDraftToBody(templatePolicy(t, BSC)).targets.first_response?.minutes).toBe(90);
    const bad = checkTemplate({ ...t, days: [], scheduleName: " ", policyName: "", firstResponseHours: "x", resolutionHours: "0" });
    expect(bad.problems).toEqual([
      "Give the schedule a name.", "Choose at least one open day.", "Give the policy a name.", "First response: enter a number.", "Resolution: at least 1 minute.",
    ]);
    expect(bad.targets).toEqual([]);
    expect(checkTemplate({ ...t, start: "17:00", end: "09:00" }).problems[0]).toMatch(/^Saturday, hours 1: start must be before end/);
  });
});

describe("Setup step 5 (/setup?step=sla)", () => {
  it("creates the schedule, then the policy counting in it; the step turns done and shows the policy", async () => {
    let policies: unknown[] = [];
    const calls = mockApi({ ...session, ...setupStatus,
      "GET /v1/sla/policies": () => ({ status: 200, body: { data: policies } }),
      "GET /v1/business-schedules": { status: 200, body: { data: [] } },
      "POST /v1/business-schedules": { status: 201, body: SCHEDULE },
      "POST /v1/sla/policies": () => { policies = [POLICY]; return { status: 201, body: POLICY }; },
    } as never);
    await renderAt("/setup?step=sla");
    const form = (await screen.findByRole("heading", { name: "Business hours and a default SLA" })).closest("section")!;
    expect((await axe.run(form.parentElement!)).violations).toEqual([]);
    const preview = screen.getByRole("complementary", { name: "Preview" });
    expect(within(preview).getByText("If a customer wrote now, these would be due")).toBeTruthy();
    expect(within(preview).getByText("First response (4 business hours)")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Time zone"), { target: { value: "Europe/London" } });
    fireEvent.click(screen.getByLabelText("Friday"));
    fireEvent.change(screen.getByLabelText("First response within"), { target: { value: "2" } });
    expect(within(preview).getByText("First response (2 business hours)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create business hours and SLA" }));
    expect(await screen.findByText(/Created Support hours and the Standard policy/)).toBeTruthy();
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.map((c) => c.url)).toEqual(["/v1/business-schedules", "/v1/sla/policies"]);
    expect((posts[0]!.body as { timezone: string; weekly: Record<string, unknown[]> }).timezone).toBe("Europe/London");
    expect((posts[0]!.body as { weekly: Record<string, unknown[]> }).weekly.fri).toEqual([]);
    expect((posts[1]!.body as { targets: unknown }).targets).toEqual({ first_response: { minutes: 120, schedule_ids: [BSC] }, resolution: { minutes: 1440, schedule_ids: [BSC] } });
    const list = screen.getByRole("list", { name: "SLA policies" });
    expect(within(list).getByText("Standard")).toBeTruthy();
    const steps = screen.getByRole("navigation", { name: "Setup steps" });
    await waitFor(() => expect(within(within(steps).getAllByRole("link")[3]!).getByText("Done")).toBeTruthy());
  });

  it("problems block creating; a failed policy keeps the saved schedule and the retry updates it instead of adding another", async () => {
    let policyFails = true;
    const calls = mockApi({ ...session, ...setupStatus,
      "GET /v1/sla/policies": { status: 200, body: { data: [] } },
      "GET /v1/business-schedules": { status: 200, body: { data: [] } },
      "POST /v1/business-schedules": { status: 201, body: SCHEDULE },
      [`PATCH /v1/business-schedules/${BSC}`]: { status: 200, body: SCHEDULE },
      "POST /v1/sla/policies": () => (policyFails
        ? { status: 409, body: { error: { code: "conflict", message: 'A policy named "Standard" already exists', request_id: "req_1" } } }
        : { status: 201, body: POLICY }),
    } as never);
    await renderAt("/setup?step=sla");
    fireEvent.change(await screen.findByLabelText("Resolution within"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Create business hours and SLA" }));
    expect(within(await screen.findByRole("alert")).getByText("Resolution: enter a number.")).toBeTruthy();
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    fireEvent.change(screen.getByLabelText("Resolution within"), { target: { value: "24" } });
    fireEvent.click(screen.getByRole("button", { name: "Create business hours and SLA" }));
    expect(await screen.findByText('A policy named "Standard" already exists')).toBeTruthy();
    policyFails = false;
    fireEvent.click(screen.getByRole("button", { name: "Create business hours and SLA" })); // unchanged schedule: no second request for it
    await waitFor(() => expect(calls.filter((c) => c.url === "/v1/sla/policies" && c.method === "POST")).toHaveLength(2));
    expect(calls.filter((c) => c.url === "/v1/business-schedules" && c.method === "POST")).toHaveLength(1);
  });

  it("after a failed policy, changed hours update the saved schedule (PATCH), never a second one", async () => {
    let n = 0;
    const calls = mockApi({ ...session, ...setupStatus,
      "GET /v1/sla/policies": { status: 200, body: { data: [] } },
      "GET /v1/business-schedules": { status: 200, body: { data: [] } },
      "POST /v1/business-schedules": { status: 201, body: SCHEDULE },
      [`PATCH /v1/business-schedules/${BSC}`]: { status: 200, body: SCHEDULE },
      "POST /v1/sla/policies": () => (n++ === 0 ? { status: 500, body: { error: { code: "internal", message: "Something went wrong", request_id: "req_1" } } } : { status: 201, body: POLICY }),
    } as never);
    await renderAt("/setup?step=sla");
    fireEvent.click(await screen.findByRole("button", { name: "Create business hours and SLA" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Closes"), { target: { value: "18:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Create business hours and SLA" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "POST" && c.url === "/v1/sla/policies")).toHaveLength(2));
    const patch = calls.find((c) => c.method === "PATCH");
    expect((patch?.body as { weekly: Record<string, unknown[]> }).weekly.mon).toEqual([{ start: "09:00", end: "18:00" }]);
    expect(calls.filter((c) => c.method === "POST" && c.url === "/v1/business-schedules")).toHaveLength(1);
    expect(calls.filter((c) => c.method === "POST" && c.url === "/v1/sla/policies")[1]!.body).toMatchObject({ targets: { first_response: { schedule_ids: [BSC] } } });
  });

  it("a workspace that already has policies sees them and links to Settings — no template, no second catch-all", async () => {
    mockApi({ ...session, ...setupStatus,
      "GET /v1/sla/policies": { status: 200, body: { data: [{ ...POLICY, enabled: false }] } },
      "GET /v1/business-schedules": { status: 200, body: { data: [SCHEDULE] } },
    } as never);
    await renderAt("/setup?step=sla");
    expect(await screen.findByRole("heading", { name: "Business hours and SLAs" })).toBeTruthy();
    expect(screen.getByText(/Every policy is disabled/)).toBeTruthy();
    expect(screen.getByText("First response 4 h · Resolution 24 h · Support hours")).toBeTruthy();
    expect(screen.getByRole("link", { name: "SLA policies" }).getAttribute("href")).toBe("/settings/sla-policies");
    expect(screen.queryByRole("button", { name: "Create business hours and SLA" })).toBeNull();
    expect((await axe.run(screen.getByRole("heading", { name: "Business hours and SLAs" }).closest("section")!)).violations).toEqual([]);
  });
});
