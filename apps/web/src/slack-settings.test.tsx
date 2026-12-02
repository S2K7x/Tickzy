import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";

/** T-304a: Settings › Slack — connect, outcome messages, disconnect. */
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const session = { "GET /v1/auth/session": { status: 200, body: SIGNED_IN } };

describe("Settings › Slack", () => {
  it("connect asks the server for the Slack URL and goes there", async () => {
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, search: "" } as Location);
    const calls = mockApi({ ...session,
      "GET /v1/channels/slack": { status: 200, body: { configured: true, connection: null } },
      "POST /v1/channels/slack/install": { status: 200, body: { url: "https://slack.com/oauth/v2/authorize?client_id=1&state=abc" } },
    } as never);
    await renderAt("/settings/slack");
    fireEvent.click(await screen.findByRole("button", { name: "Connect Slack" }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("https://slack.com/oauth/v2/authorize?client_id=1&state=abc"));
    expect(calls.some((c) => c.method === "POST" && c.url === "/v1/channels/slack/install")).toBe(true);
  });

  it("explains a failed attempt from Slack's redirect, shows the connection and disconnects after confirmation", async () => {
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, search: "?error=taken" } as Location);
    let connection: unknown = { id: "chc_1", team_id: "T1", team_name: "Acme Corp", bot_user_id: "U1", scopes: [], connected_at: "2026-12-02T10:00:00Z" };
    const calls = mockApi({ ...session,
      "GET /v1/channels/slack": () => ({ status: 200, body: { configured: true, connection } }),
      "DELETE /v1/channels/slack": () => { connection = null; return { status: 204 }; },
    } as never);
    await renderAt("/settings/slack");
    expect((await screen.findByRole("alert")).textContent).toBe("That Slack workspace is already connected to another Tickzy workspace.");
    expect(await screen.findByText("Acme Corp")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect Slack" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm disconnect" }));
    expect(await screen.findByRole("button", { name: "Connect Slack" })).toBeTruthy();
    expect(calls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("says so honestly when the server has no Slack app", async () => {
    mockApi({ ...session, "GET /v1/channels/slack": { status: 200, body: { configured: false, connection: null } } } as never);
    await renderAt("/settings/slack");
    expect(await screen.findByText(/Slack is not available on this server yet/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect Slack" })).toBeNull();
  });
});
