import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";

// T-402b-3a (ADR-048): Settings › Notifications (your SLA email choice) and the unsubscribe page from an SLA email.
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const WS = SIGNED_IN.workspaces[0]!.workspace_id;
const base = {
  "GET /v1/auth/session": { status: 200, body: SIGNED_IN },
  "GET /v1/notifications?limit=30": { status: 200, body: { data: [], unread_count: 0, next_cursor: null } },
};

describe("Settings › Notifications", () => {
  it("shows your email choice for this workspace and saves it at once", async () => {
    let on = true;
    const calls = mockApi({
      ...base,
      "GET /v1/notification-preferences": () => ({ status: 200, body: { email_sla: on, slack_sla: true, email: "maya@acme.test", slack_connected: false } }),
      "PATCH /v1/notification-preferences": (_u, init) => { on = JSON.parse(String(init.body)).email_sla; return { status: 200, body: { email_sla: on, slack_sla: true, email: "maya@acme.test", slack_connected: false } }; },
    });
    await renderAt("/settings/notifications");
    const box = await screen.findByRole("checkbox", { name: "Email me when an issue is assigned to me and about SLA warnings and breaches" });
    expect((box as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(/Sent to maya@acme\.test/)).toBeTruthy();
    // Slack not connected: said so, with the way to connect it (admins).
    expect(screen.getByText(/Slack isn't connected to/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Connect Slack" }).getAttribute("href")).toBe("/settings/slack");
    expect(screen.getByRole("link", { name: "Notifications" }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(box);
    expect(await screen.findByText("Notification emails are off.")).toBeTruthy();
    expect((box as HTMLInputElement).checked).toBe(false);
    const patch = calls.find((c) => c.method === "PATCH")!;
    expect(patch.body).toEqual({ email_sla: false });
    expect(patch.headers["tickzy-workspace"] ?? patch.headers["Tickzy-Workspace"]).toBe(WS);
    const main = screen.getByRole("heading", { name: "Notifications", level: 2 }).parentElement!.parentElement!;
    expect((await axe.run(main)).violations).toEqual([]);
  });

  it("tells viewers they receive no SLA notifications", async () => {
    mockApi({
      ...base,
      "GET /v1/auth/session": { status: 200, body: { ...SIGNED_IN, workspaces: [{ ...SIGNED_IN.workspaces[0]!, role: "viewer" }] } },
      "GET /v1/notification-preferences": { status: 200, body: { email_sla: true, slack_sla: true, email: "maya@acme.test", slack_connected: false } },
    });
    await renderAt("/settings/notifications");
    expect(await screen.findByText("Viewers don't receive notifications: they can't be assigned issues.")).toBeTruthy();
    expect(await screen.findByText(/An admin can connect it in Settings\./)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Connect Slack" })).toBeNull();
  });

  it("with Slack connected: your Slack choice saves on its own, independently of email", async () => {
    const state = { email_sla: true, slack_sla: true };
    const calls = mockApi({
      ...base,
      "GET /v1/notification-preferences": () => ({ status: 200, body: { ...state, email: "maya@acme.test", slack_connected: true } }),
      "PATCH /v1/notification-preferences": (_u, init) => { Object.assign(state, JSON.parse(String(init.body))); return { status: 200, body: { ...state, email: "maya@acme.test", slack_connected: true } }; },
    });
    await renderAt("/settings/notifications");
    const slack = await screen.findByRole("checkbox", { name: "Message me in Slack when an issue is assigned to me and about SLA warnings and breaches" });
    expect((slack as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(/direct message from the Tickzy app to your Slack account with the address maya@acme\.test/)).toBeTruthy();
    expect(screen.getByText(/triage thread also get a short note/)).toBeTruthy();
    fireEvent.click(slack);
    expect(await screen.findByText("Notification messages in Slack are off.")).toBeTruthy();
    expect((slack as HTMLInputElement).checked).toBe(false);
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ slack_sla: false }]);
    expect((screen.getByRole("checkbox", { name: "Email me when an issue is assigned to me and about SLA warnings and breaches" }) as HTMLInputElement).checked).toBe(true);
    const main = screen.getByRole("heading", { name: "Notifications", level: 2 }).parentElement!.parentElement!;
    expect((await axe.run(main)).violations).toEqual([]);
  });
});

describe("unsubscribe page", () => {
  const TOKEN = "a".repeat(32);
  it("changes nothing until the button is pressed; then confirms; the token leaves the address bar", async () => {
    window.history.replaceState(null, "", `/unsubscribe#w=${WS}&t=${TOKEN}`);
    const calls = mockApi({ "GET /v1/auth/session": { status: 401, body: { error: { code: "unauthenticated", message: "x" } } }, "POST /v1/notification-preferences/unsubscribe": { status: 200, body: { unsubscribed: true } } });
    await renderAt("/unsubscribe");
    const button = await screen.findByRole("button", { name: "Stop notification emails" });
    expect(window.location.hash).toBe("");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect((await axe.run(document.body)).violations).toEqual([]);
    fireEvent.click(button);
    expect(await screen.findByRole("heading", { name: "Notification emails stopped" })).toBeTruthy();
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ workspace_id: WS, token: TOKEN });
  });

  it("an invalid or incomplete link says so", async () => {
    window.history.replaceState(null, "", `/unsubscribe#w=${WS}&t=${TOKEN}`);
    mockApi({ "GET /v1/auth/session": { status: 200, body: SIGNED_IN }, "POST /v1/notification-preferences/unsubscribe": { status: 404, body: { error: { code: "not_found", message: "This unsubscribe link is not valid" } } } });
    await renderAt("/unsubscribe");
    fireEvent.click(await screen.findByRole("button", { name: "Stop notification emails" }));
    expect(await screen.findByRole("heading", { name: "This link didn't work" })).toBeTruthy();
    cleanup();
    window.history.replaceState(null, "", "/unsubscribe");
    await renderAt("/unsubscribe");
    expect(await screen.findByRole("heading", { name: "This link didn't work" })).toBeTruthy();
  });
});
