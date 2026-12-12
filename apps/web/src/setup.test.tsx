import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";

/** T-309 + T-403b-2 (UX S11 steps 2–5): guided setup after the workspace is created, and the Overview checklist. */
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const session = { "GET /v1/auth/session": { status: 200, body: SIGNED_IN } };
const MAYA = { user_id: SIGNED_IN.user.id, email: "maya@acme.test", name: "Maya Chen", role: "admin", status: "active", joined_at: "" };
const status = (o: { slack?: unknown; addresses?: unknown[]; inbound?: string | null; members?: unknown[]; invitations?: unknown[]; policies?: unknown[] } = {}) => ({
  "GET /v1/sla/policies": { status: 200, body: { data: o.policies ?? [] } },
  "GET /v1/business-schedules": { status: 200, body: { data: [] } },
  "GET /v1/channels/slack": { status: 200, body: { configured: true, connection: o.slack ?? null } },
  "GET /v1/channels/email/addresses": { status: 200, body: { inbound_domain: o.inbound === undefined ? "in.tickzy.test" : o.inbound, data: o.addresses ?? [] } },
  "GET /v1/channels/email/sending-domain": { status: 200, body: { configured: true, domain: null } },
  "GET /v1/members": { status: 200, body: { data: o.members ?? [MAYA] } },
  "GET /v1/invitations": { status: 200, body: { data: o.invitations ?? [] } },
});
const SLACK = { id: "chc_1", team_id: "T1", team_name: "Acme Corp", bot_user_id: "U1", scopes: [], connected_at: "2026-12-02T10:00:00Z" };

describe("Setup (/setup)", () => {
  it("starts with Slack; connecting asks to come back here", async () => {
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, search: "" } as Location);
    const calls = mockApi({ ...session, ...status(),
      "POST /v1/channels/slack/install": { status: 200, body: { url: "https://slack.com/oauth/v2/authorize?state=abc" } } } as never);
    await renderAt("/setup");
    expect(await screen.findByRole("heading", { name: "Set up Acme Cloud" })).toBeTruthy();
    const steps = screen.getByRole("navigation", { name: "Setup steps" });
    expect(within(steps).getByRole("link", { current: "step" }).textContent).toContain("Connect Slack");
    fireEvent.click(await screen.findByRole("button", { name: "Connect Slack" }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("https://slack.com/oauth/v2/authorize?state=abc"));
    expect(calls.find((c) => c.url === "/v1/channels/slack/install")?.body).toEqual({ return_to: "setup" });
  });

  it("shows each step's real state and moves on; the last step finishes to the Overview", async () => {
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, search: "?step=slack&connected=1" } as Location);
    mockApi({ ...session, ...status({ slack: SLACK }), "GET /v1/issues/stats": { status: 500, body: {} } } as never);
    const { router } = await renderAt("/setup?step=slack");
    expect(await screen.findByText("Slack is connected.")).toBeTruthy();
    const steps = screen.getByRole("navigation", { name: "Setup steps" });
    await waitFor(() => expect(within(steps).getAllByText("Done")).toHaveLength(1));
    expect(within(steps).getAllByText("Not done yet")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Next: Connect email" }));
    await waitFor(() => expect(router.state.location.search).toEqual({ step: "email" }));
    expect(await screen.findByRole("heading", { name: "Forwarding addresses" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Skip for now: Invite your team" }));
    expect(await screen.findByRole("heading", { name: "Members & roles" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Skip for now: Set business hours and SLAs" }));
    expect(await screen.findByRole("heading", { name: "Business hours and a default SLA" })).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "Finish setup" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });

  it("says when a channel cannot be offered on this server; unknown steps fall back to Slack", async () => {
    mockApi({ ...session, ...status({ inbound: null }), "GET /v1/channels/slack": { status: 200, body: { configured: false, connection: null } } } as never);
    await renderAt("/setup?step=bogus");
    const steps = await screen.findByRole("navigation", { name: "Setup steps" });
    await waitFor(() => expect(within(steps).getAllByText("Not available on this server yet")).toHaveLength(2));
    expect(within(steps).getByRole("link", { current: "step" }).textContent).toContain("Connect Slack");
  });

  it("non-admins are told to ask an admin", async () => {
    mockApi({ "GET /v1/auth/session": { status: 200, body: { ...SIGNED_IN, workspaces: [{ ...SIGNED_IN.workspaces[0]!, role: "agent" }] } } } as never);
    await renderAt("/setup");
    expect(await screen.findByText(/Only admins can connect Slack and email/)).toBeTruthy();
  });
});

describe("Overview setup checklist", () => {
  const zero = { counts: { open: 0, done: 0 }, kpis: { new_today: 0, new_yesterday: 0, waiting_on_us: 0, avg_wait_seconds: null, waiting_on_customer: 0, resolved_7d: 0, resolved_prev_7d: 0, median_first_response_seconds_7d: null },
    series: [] };
  it("marks connected steps done and links the rest to setup", async () => {
    mockApi({ ...session, ...status({ slack: SLACK, invitations: [{ id: "inv_1" }], policies: [{ id: "slp_1", enabled: false }] }), "GET /v1/issues/stats": { status: 200, body: zero } } as never);
    await renderAt("/");
    const setup = await screen.findByRole("region", { name: "Set up your workspace" });
    await waitFor(() => expect(within(setup).getAllByText("Done")).toHaveLength(2)); // Slack + team (an invitation is out)
    const link = within(setup).getByRole("link", { name: "Connect email →" });
    expect(link.getAttribute("href")).toBe("/setup?step=email");
    expect(within(setup).queryByRole("link", { name: "Connect Slack →" })).toBeNull();
    // A disabled policy starts no clock: step 5 is not done yet and links to its setup step.
    expect(within(setup).getByRole("link", { name: "Set business hours and SLAs →" }).getAttribute("href")).toBe("/setup?step=sla");
    expect(within(setup).queryByText(/Available in/)).toBeNull();
  });

  it("an enabled SLA policy marks step 5 done", async () => {
    mockApi({ ...session, ...status({ policies: [{ id: "slp_1", enabled: true }] }), "GET /v1/issues/stats": { status: 200, body: zero } } as never);
    await renderAt("/");
    const setup = await screen.findByRole("region", { name: "Set up your workspace" });
    await waitFor(() => expect(within(setup).getAllByText("Done")).toHaveLength(1));
    expect(within(setup).queryByRole("link", { name: "Set business hours and SLAs →" })).toBeNull();
  });
});
