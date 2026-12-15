import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";
import { notificationHeadline, type AppNotification } from "./lib/notifications.ts";

// T-402b-2: the top-bar bell — unread count, list, open → mark read + issue, mark all read.
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const n = (over: Partial<AppNotification>): AppNotification => ({
  id: "ntf_01JD0000000000000000000001", type: "sla.breached", issue: { id: "iss_1", key: "ACME-12", title: "CSV export times out" },
  data: { metric: "first_response", due_at: new Date(Date.now() - 60_000).toISOString() }, created_at: new Date(Date.now() - 120_000).toISOString(), read_at: null, ...over,
});
const LIST = {
  data: [
    n({}),
    n({ id: "ntf_01JD0000000000000000000002", type: "sla.warning", issue: { id: "iss_2", key: "ACME-13", title: "SSO login loops" }, data: { metric: "resolution", due_at: null } }),
    n({ id: "ntf_01JD0000000000000000000003", type: "sla.warning", read_at: new Date().toISOString() }),
  ],
  unread_count: 2, next_cursor: null,
};
const base = {
  "GET /v1/auth/session": { status: 200, body: SIGNED_IN },
  "GET /v1/issues/stats": { status: 200, body: { counts: { open: 0, waiting_on_us: 0, waiting_on_customer: 0, mine: 0, unassigned: 0, breaching: 0, done: 0 }, kpis: {}, series: [] } },
};

describe("notifications bell", () => {
  it("shows the unread count; the panel lists what happened, newest first, and is accessible", async () => {
    mockApi({ ...base, "GET /v1/notifications?limit=30": { status: 200, body: LIST } });
    await renderAt("/search");
    const bell = await screen.findByRole("button", { name: "Notifications, 2 unread" });
    expect(bell.textContent).toBe("2");
    expect(bell.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(bell);
    expect(bell.getAttribute("aria-expanded")).toBe("true");
    const panel = screen.getByRole("region", { name: "Notifications" });
    const items = within(panel).getAllByRole("listitem").map((li) => li.textContent);
    expect(items[0]).toBe("SLA breached · first responseACME-12 · CSV export times out2m · unread");
    expect(items[1]).toMatch(/^SLA due soon · resolutionACME-13 · SSO login loops.* · unread$/);
    expect(items[2]).not.toContain("unread");
    // The panel and the bell (the whole shell renders all three responsive navs in jsdom, so check these parts).
    for (const el of [panel, bell]) expect((await axe.run(el)).violations).toEqual([]);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Notifications" })).toBeNull();
    expect(document.activeElement).toBe(bell);
  });

  it("opening one marks it read and opens the issue; Mark all read clears the count", async () => {
    let unread = 2;
    const calls = mockApi({
      ...base,
      "GET /v1/notifications?limit=30": () => ({ status: 200, body: { ...LIST, unread_count: unread } }),
      "POST /v1/notifications/read": (_u, init) => { const b = JSON.parse(String(init.body)); unread = b.all ? 0 : unread - b.ids.length; return { status: 200, body: { updated: 1 } }; },
      "GET /v1/issues?status=triage,waiting_on_us,waiting_on_customer,blocked&sort=sla&limit=50": { status: 200, body: { data: [], next_cursor: null } },
    });
    const { router } = await renderAt("/search");
    fireEvent.click(await screen.findByRole("button", { name: "Notifications, 2 unread" }));
    fireEvent.click(within(screen.getByRole("region", { name: "Notifications" })).getAllByRole("button", { name: /ACME-12/ })[0]!);
    await vi.waitFor(() => expect(calls.find((c) => c.method === "POST")?.body).toEqual({ ids: ["ntf_01JD0000000000000000000001"] }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
    expect(router.state.location.search).toMatchObject({ issue: "ACME-12" });
    expect(screen.queryByRole("region", { name: "Notifications" })).toBeNull();
    const bell = await screen.findByRole("button", { name: "Notifications, 1 unread" });

    fireEvent.click(bell);
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
    await vi.waitFor(() => expect(calls.filter((c) => c.method === "POST").at(-1)?.body).toEqual({ all: true }));
    await screen.findByRole("button", { name: "Notifications" });
    expect((screen.getByRole("button", { name: "Mark all read" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says when there is nothing yet, and when loading failed", async () => {
    mockApi({ ...base, "GET /v1/notifications?limit=30": { status: 200, body: { data: [], unread_count: 0, next_cursor: null } } });
    await renderAt("/search");
    fireEvent.click(await screen.findByRole("button", { name: "Notifications" }));
    expect(await screen.findByText(/No notifications yet/)).toBeTruthy();
    cleanup();
    vi.unstubAllGlobals();
    mockApi({ ...base, "GET /v1/notifications?limit=30": { status: 500, body: { error: { code: "internal", message: "boom", request_id: "req_1" } } } });
    await renderAt("/search");
    const bell = await screen.findByRole("button", { name: "Notifications" });
    fireEvent.click(bell);
    expect(await screen.findByRole("alert")).toBeTruthy();
  });

  it("headline names the metric", () => {
    expect(notificationHeadline({ type: "sla.warning", data: { metric: "next_response", due_at: null } })).toBe("SLA due soon · next response");
    expect(notificationHeadline({ type: "sla.breached", data: { metric: null, due_at: null } })).toBe("SLA breached · target");
  });
});

describe("assigned-to-you notifications (T-404c)", () => {
  it("say who assigned the issue, or that round-robin did, and pass axe in the panel", async () => {
    const assigned = (id: string, data: AppNotification["data"], key: string) =>
      n({ id, type: "issue.assigned", issue: { id: `iss_${key}`, key, title: "Refund for Globex" }, data });
    expect(notificationHeadline({ type: "issue.assigned", data: { metric: null, due_at: null, by: "Dana Reyes", automation: null } })).toBe("Assigned to you by Dana Reyes");
    expect(notificationHeadline({ type: "issue.assigned", data: { metric: null, due_at: null, by: null, automation: "round_robin" } })).toBe("Assigned to you · round-robin");
    expect(notificationHeadline({ type: "issue.assigned", data: { metric: null, due_at: null, by: null, automation: null } })).toBe("Assigned to you");
    mockApi({ ...base, "GET /v1/notifications?limit=30": { status: 200, body: { data: [
      assigned("ntf_01JD0000000000000000000011", { metric: null, due_at: null, by: "Dana Reyes", automation: null }, "ACME-20"),
      assigned("ntf_01JD0000000000000000000012", { metric: null, due_at: null, by: null, automation: "round_robin" }, "ACME-21"),
    ], unread_count: 2, next_cursor: null } } });
    await renderAt("/search");
    fireEvent.click(await screen.findByRole("button", { name: "Notifications, 2 unread" }));
    const panel = screen.getByRole("region", { name: "Notifications" });
    const items = within(panel).getAllByRole("listitem").map((li) => li.textContent);
    expect(items[0]).toBe("Assigned to you by Dana ReyesACME-20 · Refund for Globex2m · unread");
    expect(items[1]).toMatch(/^Assigned to you · round-robinACME-21/);
    expect((await axe.run(panel)).violations).toEqual([]);
  });
});
