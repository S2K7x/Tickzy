import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";

/** Reply as yourself in Slack (T-306b, ADR-056): Settings › Slack, the composer and the timeline. */
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });
const as = (role: string) => ({ "GET /v1/auth/session": { status: 200, body: { ...SIGNED_IN, workspaces: [{ ...SIGNED_IN.workspaces[0]!, role }] } } });
const ME = "GET /v1/channels/slack/me";
const status = (account: unknown, available = true) => ({ status: 200, body: { available, team_name: available ? "Acme Corp" : null, account } });
const BEN = { name: "Ben", connected_at: "2026-12-25T10:00:00Z" };
const at = (search: string, assign = vi.fn()) => { vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, search } as Location); return assign; };
const card = () => screen.findByRole("region", { name: "Reply as yourself" });

describe("Settings › Slack › Reply as yourself", () => {
  it("an agent connects their own account: says what Tickzy may do, then goes to Slack", async () => {
    const assign = at("");
    const calls = mockApi({ ...as("agent"), [ME]: status(null), "POST /v1/channels/slack/me/connect": { status: 200, body: { url: "https://slack.com/oauth/v2/authorize?x=1" } } });
    await renderAt("/settings/slack");
    const c = await card();
    expect(await within(c).findByText(/it cannot read your messages or channels/)).toBeTruthy();
    expect((await axe.run(c)).violations).toEqual([]);
    fireEvent.click(within(c).getByRole("button", { name: "Connect my Slack account" }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("https://slack.com/oauth/v2/authorize?x=1"));
    // The workspace connection stays an admin matter.
    expect(screen.queryByRole("button", { name: "Connect Slack" })).toBeNull();
    expect(calls.some((x) => x.url === "/v1/channels/slack")).toBe(false);
  });

  it("back from Slack: connected, shown as whom, and can be stopped", async () => {
    at("?member=connected");
    let account: unknown = BEN;
    mockApi({ ...as("agent"), [ME]: () => status(account), "DELETE /v1/channels/slack/me": () => { account = null; return { status: 204 }; } });
    await renderAt("/settings/slack");
    const c = await card();
    expect(within(c).getByText("Your Slack account is connected. Your replies are now sent as you.").getAttribute("role")).toBe("status");
    expect((await within(c).findByText("Ben")).parentElement!.textContent).toBe("Your replies are sent as Ben in Acme Corp.");
    fireEvent.click(within(c).getByRole("button", { name: "Stop replying as myself" }));
    expect(await within(c).findByRole("button", { name: "Connect my Slack account" })).toBeTruthy();
    expect(within(c).queryByText(/now sent as you/)).toBeNull();
  });

  it.each([["wrong_workspace", /different Slack workspace/], ["taken", /Another member already replies/], ["something-new", /did not complete/]])("explains a refused attempt (%s)", async (reason, text) => {
    at(`?member=${reason}`);
    mockApi({ ...as("agent"), [ME]: status(null) });
    await renderAt("/settings/slack");
    expect(within(await card()).getByRole("alert").textContent).toMatch(text);
  });

  it("without a connected Slack workspace it says so; viewers do not get it and do not ask the API", async () => {
    at("");
    mockApi({ ...as("agent"), [ME]: status(null, false) });
    await renderAt("/settings/slack");
    expect(await within(await card()).findByText(/once an admin has connected Slack/)).toBeTruthy();
    cleanup();
    const calls = mockApi({ ...as("viewer") });
    await renderAt("/settings/slack");
    expect(await screen.findByText(/Only admins can connect Slack/)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Reply as yourself" })).toBeNull();
    expect(calls.some((x) => x.url.startsWith("/v1/channels/slack"))).toBe(false);
  });
});

describe("Inbox", () => {
  const ISSUE = { id: "iss_1", key: "ACME-1", number: 1, title: "Help", status: { category: "waiting_on_us", id: "sts_1", name: "Waiting on us" }, priority: "high", assignee: null, team_id: null, account: null,
    requester: { id: "con_1", name: "Hank" }, channel: "slack", product_area: null, labels: [], fields: {}, sla: [], first_response_at: null, resolved_at: null, created_at: "2026-11-23T09:00:00Z", updated_at: "2026-11-23T09:00:00Z", version: 1, merged_into: null };
  const msg = (id: string, text: string, over: Record<string, unknown>) => ({ kind: "message", id, created_at: "2026-11-23T09:00:01Z", message: { id, conversation_id: "cnv_a", visibility: "public", direction: "out",
    author: { type: "member", id: "usr_2", name: "Ben" }, body: { text }, source: "ui", delivery_state: "sent", meta: {}, ...over } });
  const inbox = (account: unknown, channel = "slack") => mockApi({
    ...as("agent"), [ME]: status(account),
    "GET /v1/issues/ACME-1": { status: 200, body: { ...ISSUE, channel } },
    "GET /v1/issues/ACME-1/timeline": { status: 200, body: { data: [
      msg("m0", "Help me", { direction: "in", source: channel, author: { type: "contact", id: "c", name: "Hank" }, delivery_state: "received" }),
      msg("m1", "As me", { meta: { slack_sender: { as: "user", user_id: "U1" } } }),
      msg("m2", "As the app", { meta: { slack_sender: { as: "bot", fallback: "not_in_channel" } } }),
      msg("m3", "Plain bot", { meta: { slack_sender: { as: "bot" } } }),
      msg("m4", "Under way", { delivery_state: "pending", meta: { slack_sender: { as: "user", user_id: "U1" } } }),
    ], truncated: false } },
    "GET /v1/channels/delivery": { status: 200, body: { deliverable: ["slack", "email"] } }, "GET /v1/members": { status: 200, body: { data: [] } },
  });
  const item = async (text: string) => (await screen.findByText(text)).closest("li")!.textContent!;

  it("the composer says a Slack reply goes out as you; the timeline says who each reply came from", async () => {
    inbox(BEN);
    await renderAt("/inbox?issue=ACME-1");
    expect(await screen.findByText(/Sent to the customer's conversation as you \(Ben\)\./)).toBeTruthy();
    expect(await item("As me")).toContain("from their own Slack account");
    expect(await item("As the app")).toContain("Sent by the Tickzy app with their name: they are not in this Slack channel.");
    expect(await item("Plain bot")).not.toMatch(/Slack account|Tickzy app/);
    expect(await item("Under way")).not.toContain("Slack account");
  });

  it("says nothing of the kind without an own account, or on another channel", async () => {
    inbox(null);
    await renderAt("/inbox?issue=ACME-1");
    expect(await screen.findByText(/Sent to the customer's conversation\./)).toBeTruthy();
    cleanup();
    const calls = inbox(BEN, "email");
    await renderAt("/inbox?issue=ACME-1");
    expect(await screen.findByText(/Sent to the customer's conversation\./)).toBeTruthy();
    expect(calls.some((c) => c.url === "/v1/channels/slack/me")).toBe(false);
  });
});
