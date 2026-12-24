import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";
import { describeEvent, hasSeveralThreads, type TimelineItem } from "./lib/issues.ts";

/** Splitting an issue in the inbox (T-305b-2c-1, ADR-054). */
const ISSUE = {
  id: "iss_1", key: "ACME-12", number: 12, title: "Export is broken", status: { category: "waiting_on_us", id: "sts_1", name: "Open" },
  priority: "high", assignee: null, team_id: null, account: null, requester: { id: "con_1", name: "Hank" }, channel: "slack", product_area: null, labels: [], fields: {}, sla: [],
  first_response_at: null, resolved_at: null, created_at: "2026-11-23T09:00:00Z", updated_at: new Date().toISOString(), version: 3,
};
const NEW = { ...ISSUE, id: "iss_2", key: "ACME-13", number: 13, title: "SSO login loops" };
const msg = (id: string, text: string, thread?: string, visibility = "public") => ({ kind: "message", id, created_at: "2026-11-23T09:00:01Z", message: { id, visibility, direction: visibility === "public" ? "in" : "out",
  author: { type: "contact", id: "con_1", name: "Hank" }, body: { text }, source: "slack", delivery_state: "received", meta: thread ? { slack_thread_ts: thread } : {} } });
const TWO = [msg("msg_1", "Export is broken", "1.1"), msg("msg_2", "SSO login loops", "2.2")];
const THREADS = [
  { message_id: "msg_1", author: "Hank", text: "Export is broken", created_at: "2026-11-23T09:00:00Z", messages: 1, stays: "first" },
  { message_id: "msg_2", author: "Lisa", text: "SSO login loops", created_at: "2026-11-23T09:01:00Z", messages: 2, stays: null },
  { message_id: "msg_3", author: null, text: "", created_at: "2026-11-23T09:02:00Z", messages: 1, stays: "deleted" },
];
const base = (over: Record<string, unknown> = {}) => mockApi({
  "GET /v1/auth/session": { status: 200, body: SIGNED_IN },
  "GET /v1/issues?status=triage,waiting_on_us,waiting_on_customer,blocked&sort=sla&limit=50": { status: 200, body: { data: [ISSUE], next_cursor: null } },
  "GET /v1/issues/ACME-12": { status: 200, body: ISSUE },
  "GET /v1/issues/ACME-12/timeline": { status: 200, body: { data: TWO, truncated: false } },
  "GET /v1/issues/ACME-12/threads": { status: 200, body: { data: THREADS } },
  "GET /v1/issues/ACME-13": { status: 200, body: NEW },
  "GET /v1/issues/ACME-13/timeline": { status: 200, body: { data: [TWO[1]], truncated: false } },
  "GET /v1/members": { status: 200, body: { data: [] } },
  ...over,
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

describe("Split issue", () => {
  it("offers the threads, keeps those that must stay, moves the chosen ones and opens the new issue", async () => {
    const calls = base({ "POST /v1/issues/ACME-12/split": { status: 201, body: { issue: NEW, original: ISSUE } } });
    const { router } = await renderAt("/inbox?issue=ACME-12");
    await userEvent.click(await screen.findByRole("button", { name: "Split" }));
    const dialog = await screen.findByRole("dialog", { name: "Split ACME-12" });
    const boxes = await within(dialog).findAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.map((b) => b.disabled)).toEqual([true, false, true]);
    expect(within(dialog).getByText("Stays in ACME-12: replies are posted in this thread.")).toBeTruthy();
    expect(within(dialog).getByText("Stays in ACME-12: its first message was deleted in Slack.")).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Move to a new issue" }) as HTMLButtonElement).disabled).toBe(true);
    const results = await axe.run(document.body, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /SSO login loops/ }));
    await userEvent.type(within(dialog).getByLabelText(/Title of the new issue/), " SSO ");
    await userEvent.click(within(dialog).getByRole("button", { name: "Move 2 messages to a new issue" }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ issue: "ACME-13" }));
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ threads: ["msg_2"], title: "SSO" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a refusal is shown and the dialog stays open", async () => {
    base({ "POST /v1/issues/ACME-12/split": { status: 409, body: { error: { code: "conflict", message: "Closed issues cannot be split.", request_id: "r" } } } });
    await renderAt("/inbox?issue=ACME-12");
    await userEvent.click(await screen.findByRole("button", { name: "Split" }));
    await userEvent.click(await screen.findByRole("checkbox", { name: /SSO login loops/ }));
    await userEvent.click(screen.getByRole("button", { name: /Move 2 messages/ }));
    expect((await within(screen.getByRole("dialog")).findByRole("alert")).textContent).toContain("Closed issues cannot be split.");
  });

  it("is offered only when there is something to split, on an open issue, to people who may change issues", async () => {
    const timeline = (data: unknown[]) => ({ "GET /v1/issues/ACME-12/timeline": { status: 200, body: { data, truncated: false } } });
    const viewer = { ...SIGNED_IN, workspaces: SIGNED_IN.workspaces.map((w) => ({ ...w, role: "viewer" })) };
    for (const over of [
      timeline([msg("msg_1", "Export is broken", "1.1"), msg("msg_2", "Same thread", "1.1"), msg("msg_3", "A note", "9.9", "internal")]),
      { "GET /v1/issues/ACME-12": { status: 200, body: { ...ISSUE, status: { category: "closed", id: "sts_9", name: "Closed" } } } },
      { "GET /v1/auth/session": { status: 200, body: viewer } },
    ]) {
      base(over);
      await renderAt("/inbox?issue=ACME-12");
      await within(await screen.findByRole("list", { name: "Timeline" })).findByText("Export is broken");
      expect(screen.queryByRole("button", { name: "Split" })).toBeNull();
      cleanup(); vi.unstubAllGlobals();
    }
  });

  it("helpers: thread count and timeline sentences", () => {
    expect(hasSeveralThreads(TWO as unknown as TimelineItem[])).toBe(true);
    expect(hasSeveralThreads([])).toBe(false);
    const say = (type: string, data: Record<string, unknown>) => describeEvent({ type, actor: { type: "user", id: null }, data }, { member: () => null });
    expect(say("issue.split_from", { key: "ACME-12" })).toBe("Split from ACME-12");
    expect(say("issue.split_to", { key: "ACME-13", messages: 1 })).toBe("1 message moved to a new issue, ACME-13");
    expect(say("issue.status_changed", { to: { category: "waiting_on_us" }, reason: "split" })).toBe("Status → Waiting on us · automatically, because messages moved to another issue");
  });
});
