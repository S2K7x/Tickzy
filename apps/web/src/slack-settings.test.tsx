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
    // The authorisation Slack's API terms ask for: what is stored, and until when.
    expect(screen.getByText(/By connecting, you allow Tickzy to store the messages and files.*erased 30 days after you disconnect/)).toBeTruthy();
    expect(calls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("a disconnected Slack workspace shows when its data will be erased; Erase now needs a confirmation (ADR-044)", async () => {
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, search: "" } as Location);
    let pending = [{ id: "chc_OLD", team_name: "Acme Corp", revoked_at: "2026-12-01T10:00:00Z", erase_after: "2026-12-31T10:00:00Z" }];
    const calls = mockApi({ ...session,
      "GET /v1/channels/slack": () => ({ status: 200, body: { configured: true, connection: null, pending_erasure: pending } }),
      "POST /v1/channels/slack/erase": () => { pending = []; return { status: 200, body: { messages: 3, issues: 1, contacts: 1, identities: 2, channels: 1, events: 0 } }; },
    } as never);
    await renderAt("/settings/slack");
    const notice = await screen.findByRole("region", { name: "Slack data from Acme Corp will be erased" });
    expect(notice.textContent).toContain(new Date("2026-12-31T10:00:00Z").toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" }));
    expect(notice.textContent).toContain("connect the same Slack workspace again");
    fireEvent.click(screen.getByRole("button", { name: "Erase now…" }));
    expect(calls.some((c) => c.url === "/v1/channels/slack/erase")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Erase now — this cannot be undone" }));
    await vi.waitFor(() => expect(screen.queryByRole("region", { name: /will be erased/ })).toBeNull());
    expect(calls.find((c) => c.url === "/v1/channels/slack/erase")?.body).toEqual({ connection_id: "chc_OLD" });
  });

  it("says so honestly when the server has no Slack app", async () => {
    mockApi({ ...session, "GET /v1/channels/slack": { status: 200, body: { configured: false, connection: null } } } as never);
    await renderAt("/settings/slack");
    expect(await screen.findByText(/Slack is not available on this server yet/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect Slack" })).toBeNull();
  });

  it("channels: bulk-enable Slack Connect channels as Customer, shared channels cannot be internal, changes saved together", async () => {
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, search: "" } as Location);
    const channels = [
      { slack_channel_id: "C0SHARED", name: "acme-support", is_private: false, is_member: true, is_ext_shared: true, endpoint: null },
      { slack_channel_id: "C0GENERAL", name: "general", is_private: false, is_member: false, is_ext_shared: false, endpoint: null },
      { slack_channel_id: "G0TEAM", name: "support-team", is_private: true, is_member: true, is_ext_shared: false,
        endpoint: { id: "che_1", endpoint_type: "internal", default_account_id: null, status: "active" } },
    ];
    const calls = mockApi({ ...session,
      "GET /v1/channels/slack": { status: 200, body: { configured: true, connection: { id: "chc_1", team_id: "T1", team_name: "Acme Corp", bot_user_id: "U1", scopes: [], connected_at: "2026-12-02T10:00:00Z" } } },
      "GET /v1/channels/slack/channels": { status: 200, body: { data: channels, truncated: false } },
      "GET /v1/accounts?limit=100": { status: 200, body: { data: [{ id: "acc_1", name: "Acme Inc" }], next_cursor: null } },
      "PATCH /v1/channels/slack/channels": { status: 200, body: { data: channels, truncated: false } },
    } as never);
    await renderAt("/settings/slack");
    await screen.findByText("#acme-support");
    const list = screen.getByRole("list", { name: "Slack channels" });
    expect(list.textContent).toContain("Tickzy is not in this channel: type /invite @Tickzy in it");
    fireEvent.click(screen.getByRole("button", { name: "Listen to all 1 Slack Connect channel as Customer" }));
    const type = screen.getByLabelText("Type of #acme-support") as HTMLSelectElement;
    expect(type.value).toBe("customer");
    expect((Array.from(type.options).find((o) => o.value === "internal") as HTMLOptionElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Customer account of #acme-support"), { target: { value: "acc_1" } });
    fireEvent.change(screen.getByLabelText("How messages in #acme-support become issues"), { target: { value: "emoji" } });
    fireEvent.change(screen.getByLabelText("Emoji"), { target: { value: ":eyes:" } });
    expect(screen.getByText(/becomes an issue when your team reacts with :eyes:/)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: /support-team/ }));
    expect(screen.getByText("2 unsaved changes")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save channels" }));
    await vi.waitFor(() => expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ channels: [
      { slack_channel_id: "C0SHARED", enabled: true, endpoint_type: "customer", default_account_id: "acc_1", ingestion_mode: "emoji", emoji: "eyes", emoji_customers: false },
      { slack_channel_id: "G0TEAM", enabled: false, endpoint_type: "internal", default_account_id: null },
    ] }));
    expect(await screen.findByText("Channels saved.")).toBeTruthy();
  });
});

