import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";

/** AI summary card (T-503a, FR-7.2, ADR-061). */
const ISSUE = {
  id: "iss_1", key: "ACME-12", number: 12, title: "CSV export times out", status: { category: "waiting_on_us", id: "sts_1", name: "Open" },
  priority: "high", assignee: null, team_id: null, account: null, requester: { id: "con_1", name: "Hank" }, channel: "email", product_area: null, labels: [], fields: {}, sla: [],
  first_response_at: null, resolved_at: null, created_at: "2026-12-23T09:00:00Z", updated_at: "2026-12-23T09:00:00Z", version: 1,
};
const message = (i: number) => ({ kind: "message", id: `msg_${i}`, created_at: `2026-12-23T09:0${i}:00Z`, message: { id: `msg_${i}`, visibility: "public", direction: "in", author: { type: "contact", id: "con_1", name: "Hank" }, body: { text: `Message ${i}` }, source: "email", delivery_state: "received" } });
const SUMMARY = { id: "aia_1", text: "The export stops after 30 seconds.", open_points: ["The team has to raise the timeout."], created_at: new Date().toISOString(), messages_read: 3, messages_total: 3, includes_notes: true, up_to_date: true };
const URL = "/v1/issues/ACME-12/ai/summary";
const open = async (get: unknown, over: Record<string, unknown> = {}, messages = 3) => {
  const calls = mockApi({
    "GET /v1/auth/session": { status: 200, body: SIGNED_IN },
    "GET /v1/issues/ACME-12": { status: 200, body: ISSUE },
    "GET /v1/issues/ACME-12/timeline": { status: 200, body: { data: Array.from({ length: messages }, (_, i) => message(i)), truncated: false } },
    [`GET ${URL}`]: { status: 200, body: get },
    ...over,
  } as Parameters<typeof mockApi>[0]);
  await renderAt("/inbox?issue=ACME-12");
  await screen.findByText("Message 0");
  await waitFor(() => expect(calls.some((c) => c.url === URL)).toBe(true));
  return calls;
};
const card = () => screen.findByRole("region", { name: "AI summary" });
const settled = () => new Promise((r) => setTimeout(r, 50));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

describe("AI summary card", () => {
  it("asks once, shows the summary with what is still open and where it comes from", async () => {
    let finish = () => {};
    const gate = new Promise<void>((r) => { finish = r; });
    const calls = await open({ available: true, summary: null }, { [`POST ${URL}`]: { status: 200, body: { available: true, summary: SUMMARY } } });
    const answer = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => { if (init?.method === "POST") await gate; return answer(url, init); });
    await userEvent.click(within(await card()).getByRole("button", { name: "Summarize" }));
    expect((await within(await card()).findByRole("button", { name: "Summarizing…" }) as HTMLButtonElement).disabled).toBe(true);
    finish();
    const c = await card();
    expect(await within(c).findByText("The export stops after 30 seconds.")).toBeTruthy();
    expect(within(c).getByText("The team has to raise the timeout.")).toBeTruthy();
    expect(within(c).getByText(/Written by AI from 3 messages, including internal notes\. Only your team sees it/)).toBeTruthy();
    expect(within(c).queryByRole("button", { name: /Summarize|Update/ })).toBeNull();
    expect(calls.filter((x) => x.method === "POST")).toHaveLength(1);
    const results = await axe.run(c, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });

  it("an older summary says the conversation changed and can be updated; it can be hidden", async () => {
    const calls = await open({ available: true, summary: { ...SUMMARY, up_to_date: false, messages_read: 200, messages_total: 301, includes_notes: false } },
      { [`POST ${URL}`]: { status: 200, body: { available: true, summary: { ...SUMMARY, id: "aia_2", text: "New text." } } } });
    const c = await card();
    expect(within(c).getByText(/the conversation has changed since/)).toBeTruthy();
    expect(within(c).getByText(/Written by AI from 200 of 301 messages \(the first and the latest\)\. Only/)).toBeTruthy();
    await userEvent.click(within(c).getByRole("button", { name: "Hide" }));
    expect(within(c).queryByText(SUMMARY.text)).toBeNull();
    await userEvent.click(within(c).getByRole("button", { name: "Update" }));
    expect(await within(c).findByText("New text.")).toBeTruthy();
    expect(within(c).queryByText(/has changed since/)).toBeNull();
    expect(calls.filter((x) => x.method === "POST")).toHaveLength(1);
  });

  it("a failure is shown and can be tried again", async () => {
    await open({ available: true, summary: null }, { [`POST ${URL}`]: { status: 409, body: { error: { code: "conflict", message: "This month's AI budget is used up. An admin can raise it.", request_id: "r" } } } });
    await userEvent.click(within(await card()).getByRole("button", { name: "Summarize" }));
    expect((await within(await card()).findByRole("alert")).textContent).toBe("This month's AI budget is used up. An admin can raise it.");
    expect(within(await card()).getByRole("button", { name: "Summarize" })).toBeTruthy();
  });

  it("nothing is offered when AI is off or the conversation is short", async () => {
    await open({ available: false, summary: null });
    await settled();
    expect(screen.queryByRole("region", { name: "AI summary" })).toBeNull();
    cleanup();
    await open({ available: true, summary: null }, {}, 2);
    await settled();
    expect(screen.queryByRole("region", { name: "AI summary" })).toBeNull();
  });

  it("collaborators read a summary but cannot ask for one", async () => {
    const session = { "GET /v1/auth/session": { status: 200, body: { ...SIGNED_IN, workspaces: [{ ...SIGNED_IN.workspaces[0]!, role: "collaborator" }] } } };
    await open({ available: true, summary: { ...SUMMARY, up_to_date: false } }, session);
    expect(within(await card()).getByText(SUMMARY.text)).toBeTruthy();
    expect(within(await card()).queryByRole("button", { name: "Update" })).toBeNull();
    cleanup();
    await open({ available: true, summary: null }, session);
    await settled();
    expect(screen.queryByRole("region", { name: "AI summary" })).toBeNull();
  });
});
