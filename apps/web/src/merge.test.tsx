import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";
import { describeEvent, hasSeveralThreads, replyTargets, type Issue, type TimelineItem } from "./lib/issues.ts";
import { mergeProblem } from "./components/MergeIssuesDialog.tsx";

/** Merging issues in the inbox (T-305b-2c-2, ADR-055). */
const GLOBEX = { id: "acc_1", name: "Globex", tier: null };
const A = {
  id: "iss_1", key: "ACME-12", number: 12, title: "Export is broken", status: { category: "waiting_on_us", id: "sts_1", name: "Waiting on us" },
  priority: "high", assignee: null, team_id: null, account: GLOBEX, requester: { id: "con_1", name: "Hank" }, channel: "email", product_area: null, labels: [], fields: {}, sla: [],
  first_response_at: null, resolved_at: null, created_at: "2026-11-23T09:00:00Z", updated_at: new Date().toISOString(), version: 3, merged_into: null,
};
const B = { ...A, id: "iss_2", key: "ACME-13", number: 13, title: "CSV export fails", channel: "slack", requester: { id: "con_2", name: "Lisa" }, created_at: "2026-11-23T10:00:00Z" };
const C = { ...B, id: "iss_3", key: "ACME-14", number: 14, title: "Unrelated", account: { id: "acc_2", name: "Initech", tier: null } };
const msg = (id: string, conversation: string, name: string, source: string, text: string, over: Record<string, unknown> = {}) => ({ kind: "message", id, created_at: "2026-11-23T09:00:01Z", message: { id, conversation_id: conversation, visibility: "public", direction: "in",
  author: { type: "contact", id: name, name }, body: { text }, source, delivery_state: "received", meta: {}, ...over } });
const BOTH = [msg("msg_1", "cnv_a", "Hank", "email", "Export is broken"), msg("msg_2", "cnv_b", "Lisa", "slack", "CSV export fails")];
const base = (over: Record<string, unknown> = {}) => mockApi({
  "GET /v1/auth/session": { status: 200, body: SIGNED_IN },
  "GET /v1/issues?status=triage,waiting_on_us,waiting_on_customer,blocked&sort=sla&limit=50": { status: 200, body: { data: [B, A, C], next_cursor: null } },
  "GET /v1/issues/ACME-12": { status: 200, body: A },
  "GET /v1/issues/ACME-12/timeline": { status: 200, body: { data: BOTH, truncated: false } },
  "GET /v1/channels/delivery": { status: 200, body: { deliverable: ["email", "slack"] } },
  "GET /v1/members": { status: 200, body: { data: [] } },
  ...over,
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });
const select = async (...keys: string[]) => { for (const k of keys) await userEvent.click(await screen.findByRole("checkbox", { name: `Select ${k}` })); };
const mergeButton = () => screen.getByRole("button", { name: "Merge…" }) as HTMLButtonElement;

describe("Merge issues", () => {
  it("two selected issues: keeps the older one by default, says what happens, merges and opens it", async () => {
    const calls = base({ "POST /v1/issues/ACME-12/merge": { status: 200, body: { issue: A, merged: { ...B, merged_into: { id: "iss_1", key: "ACME-12" } } } } });
    const { router } = await renderAt("/inbox");
    await select("ACME-13");
    expect(mergeButton().disabled).toBe(true);
    await select("ACME-12");
    await userEvent.click(mergeButton());
    const dialog = await screen.findByRole("dialog", { name: "Merge issues" });
    const radios = within(dialog).getAllByRole("radio") as HTMLInputElement[];
    expect(radios.map((r) => r.checked)).toEqual([true, false]);
    expect(within(dialog).getByText(/messages and notes of ACME-13 move to ACME-12.*cannot be undone/)).toBeTruthy();
    const results = await axe.run(document.body, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
    await userEvent.click(radios[1]!);
    expect(within(dialog).getByRole("button", { name: "Merge into ACME-13" })).toBeTruthy();
    await userEvent.click(radios[0]!);
    await userEvent.click(within(dialog).getByRole("button", { name: "Merge into ACME-12" }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ issue: "ACME-12" }));
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ issue: "ACME-13" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("region", { name: "Bulk actions" })).toBeNull();
  });

  it("issues of different accounts cannot be merged; three issues neither", async () => {
    base();
    await renderAt("/inbox");
    await select("ACME-12", "ACME-14");
    await userEvent.click(mergeButton());
    const dialog = await screen.findByRole("dialog", { name: "Merge issues" });
    expect(within(dialog).getByRole("alert").textContent).toContain("different accounts (Globex and Initech)");
    expect((within(dialog).getByRole("button", { name: /^Merge into/ }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await select("ACME-13");
    expect(mergeButton().disabled).toBe(true);
  });

  it("a refusal is shown and the dialog stays open; people who cannot change issues are not offered it", async () => {
    base({ "POST /v1/issues/ACME-12/merge": { status: 409, body: { error: { code: "conflict", message: "ACME-13 is closed and cannot be merged.", request_id: "r" } } } });
    await renderAt("/inbox");
    await select("ACME-12", "ACME-13");
    await userEvent.click(mergeButton());
    await userEvent.click(await screen.findByRole("button", { name: "Merge into ACME-12" }));
    expect((await within(screen.getByRole("dialog")).findByRole("alert")).textContent).toContain("ACME-13 is closed");
    cleanup(); vi.unstubAllGlobals();
    base({ "GET /v1/auth/session": { status: 200, body: { ...SIGNED_IN, workspaces: SIGNED_IN.workspaces.map((w) => ({ ...w, role: "viewer" })) } } });
    await renderAt("/inbox");
    await select("ACME-12", "ACME-13");
    expect(screen.queryByRole("button", { name: "Merge…" })).toBeNull();
  });

  it("a merged issue links to where the conversation continues instead of offering a reply", async () => {
    base({ "GET /v1/issues/ACME-13": { status: 200, body: { ...B, status: { category: "closed", id: "sts_9", name: "Closed" }, merged_into: { id: "iss_1", key: "ACME-12" } } }, "GET /v1/issues/ACME-13/timeline": { status: 200, body: { data: [], truncated: false } } });
    const { router } = await renderAt("/inbox?issue=ACME-13");
    const note = await screen.findByText(/This issue was merged/);
    expect(screen.queryByRole("form", { name: "Composer" })).toBeNull();
    await userEvent.click(within(note).getByRole("link", { name: "ACME-12" }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ issue: "ACME-12" }));
  });

  it("with several conversations the composer names where the reply goes and sends it there", async () => {
    const calls = base({ "POST /v1/issues/ACME-12/messages": { status: 201, body: {} } });
    await renderAt("/inbox?issue=ACME-12");
    const to = await screen.findByLabelText("Reply to") as HTMLSelectElement;
    expect([...to.options].map((o) => o.textContent)).toEqual(["Lisa · Slack — CSV export fails", "Hank · Email — Export is broken"]);
    const posted = () => calls.filter((c) => c.method === "POST").map((c) => c.body);
    await userEvent.type(screen.getByLabelText("Reply to the customer"), "Hi");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posted()).toEqual([{ body: "Hi", visibility: "public", conversation_id: "cnv_b" }]));
    await userEvent.selectOptions(to, "cnv_a");
    await userEvent.type(screen.getByLabelText("Reply to the customer"), "Hank");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(posted()[1]).toMatchObject({ conversation_id: "cnv_a" }));
    await userEvent.click(screen.getByRole("radio", { name: "Internal note" }));
    expect(screen.queryByLabelText("Reply to")).toBeNull();
    await userEvent.type(screen.getByLabelText("Internal note"), "n");
    await userEvent.click(screen.getByRole("button", { name: "Add note" }));
    await waitFor(() => expect(posted()[2]).toEqual({ body: "n", visibility: "internal" }));
  });

  it("one conversation: no choice, nothing extra is sent", async () => {
    const calls = base({ "GET /v1/issues/ACME-12/timeline": { status: 200, body: { data: [BOTH[0]], truncated: false } }, "POST /v1/issues/ACME-12/messages": { status: 201, body: {} } });
    await renderAt("/inbox?issue=ACME-12");
    await userEvent.type(await screen.findByLabelText("Reply to the customer"), "Hi");
    expect(screen.queryByLabelText("Reply to")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(calls.find((c) => c.method === "POST")!.body).toEqual({ body: "Hi", visibility: "public" }));
  });

  it("helpers: reply targets, merge rules and timeline sentences", () => {
    const items = [...BOTH, msg("msg_3", "cnv_a", "Hank", "email", "Again"), msg("msg_4", "cnv_b", "Lisa", "slack", "Out of office", { meta: { automated: true } }), msg("msg_5", "cnv_c", "Maya", "ui", "note", { direction: "out", visibility: "internal" })] as unknown as TimelineItem[];
    expect(replyTargets(items).map((t) => [t.id, t.text])).toEqual([["cnv_a", "Again"], ["cnv_b", "CSV export fails"]]);
    const slackMsg = (id: string, conversation: string, ts: string) => msg(id, conversation, "Lisa", "slack", id, { meta: { slack_thread_ts: ts } }) as unknown as TimelineItem;
    expect(hasSeveralThreads([slackMsg("1", "cnv_a", "1.1"), slackMsg("2", "cnv_b", "2.2")])).toBe(false); // merged: nothing to split
    expect(hasSeveralThreads([slackMsg("1", "cnv_a", "1.1"), slackMsg("2", "cnv_b", "2.2"), slackMsg("3", "cnv_b", "3.3")])).toBe(true);
    const as = (i: unknown, category: string) => ({ ...(i as Issue), status: { category, id: "s", name: category } }) as Issue;
    expect(mergeProblem(as(A, "blocked"), as(B, "resolved"))).toBeNull();
    expect(mergeProblem(as({ ...A, account: null }, "triage"), as(C, "triage"))).toBeNull();
    expect(mergeProblem(as(A, "resolved"), as(B, "triage"))).toContain("Only an open issue can be kept");
    for (const s of ["closed", "ignored"]) expect(mergeProblem(as(A, "triage"), as(B, s))).toContain("cannot be merged");
    const say = (type: string, data: Record<string, unknown>) => describeEvent({ type, actor: { type: "user", id: null }, data }, { member: () => null });
    expect(say("issue.merged_from", { key: "ACME-13", messages: 1 })).toBe("ACME-13 was merged into this issue (1 message)");
    expect(say("issue.merged_into", { key: "ACME-12", messages: 1 })).toBe("Merged into ACME-12");
    expect(say("issue.status_changed", { to: { category: "waiting_on_us" }, reason: "merge" })).toBe("Status → Waiting on us · automatically, because issues were merged");
  });
});
