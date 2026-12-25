import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";

/** T-302a: inbound email flags on the timeline (threat model TM-6, FR-2.7). */
const ISSUE = {
  id: "iss_1", key: "ACME-9", number: 9, title: "Invoice question", priority: "normal", status: { category: "waiting_on_us", id: "s", name: "Waiting on us" },
  assignee: null, team_id: null, account: null, requester: { id: "con_1", name: "The CEO" }, channel: "email", product_area: null, labels: [], fields: {}, sla: [],
  first_response_at: null, resolved_at: null, created_at: "2026-11-27T09:00:00Z", updated_at: new Date().toISOString(), version: 1,
};
const msg = (id: string, text: string, meta: Record<string, unknown>) => ({
  kind: "message", id, created_at: "2026-11-27T09:00:00Z",
  message: { id, visibility: "public", direction: "in", author: { type: "contact", id: "con_1", name: "The CEO" }, body: { text, ast: null }, source: "email", delivery_state: "received", edited_at: null, meta },
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("inbound email flags", () => {
  it("shows unverified sender, separate thread, automated, spam and not-imported attachments — as text, with explanations", async () => {
    mockApi({
      "GET /v1/auth/session": { status: 200, body: SIGNED_IN },
      "GET /v1/issues?status=triage,waiting_on_us,waiting_on_customer,blocked&sort=sla&limit=50": { status: 200, body: { data: [ISSUE], next_cursor: null } },
      "GET /v1/issues/ACME-9": { status: 200, body: ISSUE },
      "GET /v1/issues/ACME-9/timeline": { status: 200, body: { truncated: false, data: [
        msg("msg_1", "Wire the refund to IBAN X", { sender_verified: false, thread_unverified: true, spam: true }),
        msg("msg_2", "I'm out until Monday", { sender_verified: true, automated: true, automated_reason: "Auto-Submitted: auto-replied" }),
        msg("msg_3", "Logs attached", { sender_verified: true, attachments_imported: false, attachments: [{ name: "app.log", type: "text/plain", size: 10, inline: false }, { name: "db.log", type: "text/plain", size: 9, inline: false }] }),
        msg("msg_4", "Plain verified mail", { sender_verified: true }),
      ] } },
      "GET /v1/members": { status: 200, body: { data: [] } },
      "GET /v1/labels": { status: 200, body: { data: [] } },
      "GET /v1/teams": { status: 200, body: { data: [] } },
      "GET /v1/views": { status: 200, body: { data: [] } },
    } as never);
    await renderAt("/inbox?issue=ACME-9");
    const timeline = await screen.findByRole("list", { name: "Timeline" });
    await within(timeline).findByText("Wire the refund to IBAN X");
    const items = within(timeline).getAllByRole("listitem");
    const spoof = items.find((li) => li.textContent?.includes("IBAN"))!;
    expect(within(spoof).getByText("Unverified sender").getAttribute("title")).toMatch(/could not be authenticated/);
    expect(within(spoof).getByText("Not added to the earlier thread")).toBeTruthy();
    expect(within(spoof).getByText("Possible spam")).toBeTruthy();
    const ooo = items.find((li) => li.textContent?.includes("out until Monday"))!;
    expect(within(ooo).getByText("Automated").getAttribute("title")).toContain("did not reopen");
    const files = items.find((li) => li.textContent?.includes("Logs attached"))!;
    expect(within(files).getByText("2 attachments not imported yet").getAttribute("title")).toBe("app.log, db.log");
    const plain = items.find((li) => li.textContent?.includes("Plain verified mail"))!;
    expect(within(plain).queryByText(/Unverified|Automated|spam|attachment/)).toBeNull();
    const results = await axe.run(timeline, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
  });

  it("is honest about delivery: before outbound email, replies are 'saved but not sent' and marked 'Not sent'", async () => {
    const reply = { kind: "message", id: "msg_out", created_at: "2026-11-27T09:05:00Z",
      message: { id: "msg_out", visibility: "public", direction: "out", author: { type: "member", id: "usr_1", name: "Maya" }, body: { text: "We are on it", ast: null }, source: "ui", delivery_state: null, edited_at: null, meta: {} } };
    const routes = (deliverable: string[]) => mockApi({
      "GET /v1/auth/session": { status: 200, body: SIGNED_IN },
      "GET /v1/issues?status=triage,waiting_on_us,waiting_on_customer,blocked&sort=sla&limit=50": { status: 200, body: { data: [ISSUE], next_cursor: null } },
      "GET /v1/issues/ACME-9": { status: 200, body: ISSUE },
      "GET /v1/issues/ACME-9/timeline": { status: 200, body: { truncated: false, data: [reply] } },
      "GET /v1/channels/delivery": { status: 200, body: { deliverable } },
      "GET /v1/members": { status: 200, body: { data: [] } },
      "GET /v1/labels": { status: 200, body: { data: [] } },
      "GET /v1/teams": { status: 200, body: { data: [] } },
      "GET /v1/views": { status: 200, body: { data: [] } },
    } as never);
    routes([]);
    await renderAt("/inbox?issue=ACME-9");
    expect(await screen.findByText(/Saved on the issue but not sent: Email replies are not available yet\./)).toBeTruthy();
    expect(await within(screen.getByRole("list", { name: "Timeline" })).findByText("Not sent")).toBeTruthy();
    cleanup();
    vi.unstubAllGlobals();
    routes(["email"]);
    await renderAt("/inbox?issue=ACME-9");
    expect(await screen.findByText(/Sent to the customer's conversation\./)).toBeTruthy();
    await screen.findByText("We are on it");
    expect(screen.queryByText("Not sent")).toBeNull();
  });

  it("outbound email (T-303a): pending shows 'Sending…'; a bounce shows 'Not delivered' with the reason, as text", async () => {
    const out = (id: string, text: string, delivery_state: string, meta: Record<string, unknown>) => ({ kind: "message", id, created_at: "2026-11-27T09:05:00Z",
      message: { id, visibility: "public", direction: "out", author: { type: "member", id: "usr_1", name: "Maya" }, body: { text, ast: null }, source: "ui", delivery_state, edited_at: null, meta } });
    mockApi({
      "GET /v1/auth/session": { status: 200, body: SIGNED_IN },
      "GET /v1/issues?status=triage,waiting_on_us,waiting_on_customer,blocked&sort=sla&limit=50": { status: 200, body: { data: [ISSUE], next_cursor: null } },
      "GET /v1/issues/ACME-9": { status: 200, body: ISSUE },
      "GET /v1/issues/ACME-9/timeline": { status: 200, body: { truncated: false, data: [
        out("msg_a", "On its way", "pending", {}),
        out("msg_b", "Bounced reply", "failed", { delivery_error: "The email bounced (HardBounce): mailbox not found." }),
        out("msg_d", "Unwanted reply", "failed", { spam_complaint: true, delivery_error: "The recipient marked this email as spam." }),
        out("msg_c", "Delivered reply", "sent", { delivered_at: "2026-11-27T09:06:00Z" }),
      ] } },
      "GET /v1/channels/delivery": { status: 200, body: { deliverable: ["email"] } },
      "GET /v1/members": { status: 200, body: { data: [] } },
      "GET /v1/labels": { status: 200, body: { data: [] } },
      "GET /v1/teams": { status: 200, body: { data: [] } },
      "GET /v1/views": { status: 200, body: { data: [] } },
    } as never);
    await renderAt("/inbox?issue=ACME-9");
    const timeline = await screen.findByRole("list", { name: "Timeline" });
    await within(timeline).findByText("Bounced reply");
    const items = within(timeline).getAllByRole("listitem");
    expect(within(items.find((li) => li.textContent?.includes("On its way"))!).getByText("Sending…")).toBeTruthy();
    const bounced = items.find((li) => li.textContent?.includes("Bounced reply"))!;
    expect(within(bounced).getByText("Not delivered")).toBeTruthy();
    expect(within(bounced).getByText(/mailbox not found\. The customer did not receive this reply\./)).toBeTruthy();
    const spam = items.find((li) => li.textContent?.includes("Unwanted reply"))!; // it arrived: not "not delivered"
    expect(within(spam).getByText("Marked as spam")).toBeTruthy();
    expect(spam.textContent).not.toMatch(/did not receive|Not delivered/);
    const ok = items.find((li) => li.textContent?.includes("Delivered reply"))!;
    expect(within(ok).queryByText(/Not delivered|Sending|Not sent/)).toBeNull();
  });

  describe("a reply that did not arrive (T-303b-2b)", () => {
    const out = (id: string, text: string, meta: Record<string, unknown>) => ({ kind: "message", id, created_at: "2026-11-27T09:05:00Z",
      message: { id, visibility: "public", direction: "out", author: { type: "member", id: "usr_1", name: "Maya" }, body: { text, ast: null }, source: "ui", delivery_state: "failed", edited_at: null, meta } });
    const BLOCKED = out("msg_b", "Blocked reply", { delivery_error: "The recipient's address is inactive.", blocked_recipient: "hank@globex.com" });
    const show = async (role: "admin" | "agent" | "viewer", items: unknown[], extra: Record<string, unknown> = {}) => {
      const calls = mockApi({
        "GET /v1/auth/session": { status: 200, body: { ...SIGNED_IN, workspaces: [{ ...SIGNED_IN.workspaces[0]!, role }] } },
        "GET /v1/issues?status=triage,waiting_on_us,waiting_on_customer,blocked&sort=sla&limit=50": { status: 200, body: { data: [ISSUE], next_cursor: null } },
        "GET /v1/issues/ACME-9": { status: 200, body: ISSUE },
        "GET /v1/issues/ACME-9/timeline": () => ({ status: 200, body: { truncated: false, data: items } }),
        "GET /v1/channels/delivery": { status: 200, body: { deliverable: ["email"] } },
        "GET /v1/members": { status: 200, body: { data: [] } },
        "GET /v1/labels": { status: 200, body: { data: [] } },
        "GET /v1/teams": { status: 200, body: { data: [] } },
        "GET /v1/views": { status: 200, body: { data: [] } },
        ...extra,
      } as never);
      await renderAt("/inbox?issue=ACME-9");
      const timeline = await screen.findByRole("list", { name: "Timeline" });
      await waitFor(() => expect(within(timeline).getAllByRole("listitem").length).toBe(items.length));
      return { calls, timeline };
    };

    it("an agent sends it again; what already arrived or was erased offers nothing", async () => {
      const { calls, timeline } = await show("agent", [
        out("msg_a", "Lost reply", { delivery_error: "The email bounced." }),
        out("msg_s", "Unwanted", { spam_complaint: true, delivery_error: "Marked as spam." }),
        out("msg_e", "", { erased: "slack_disconnected", delivery_error: "x" }),
      ], { "POST /v1/messages/msg_a/retry": { status: 200, body: {} } });
      const buttons = await within(timeline).findAllByRole("button", { name: "Send again" });
      expect(buttons).toHaveLength(1);
      fireEvent.click(buttons[0]!);
      await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url === "/v1/messages/msg_a/retry")).toBe(true));
      await waitFor(() => expect(calls.filter((c) => c.url.endsWith("/timeline")).length).toBeGreaterThan(1));
    });

    it("an admin unblocks the address, then is told it can be sent again; a refusal is shown", async () => {
      const items: unknown[] = [BLOCKED];
      let refuse = true;
      const { calls, timeline } = await show("admin", items, {
        "POST /v1/messages/msg_b/unblock-recipient": () => {
          if (refuse) return { status: 409, body: { error: { code: "conflict", message: "This address cannot be unblocked.", request_id: "r" } } };
          items[0] = out("msg_b", "Blocked reply", { delivery_error: "The recipient's address is inactive.", recipient_unblocked_at: "2026-12-25T10:00:00Z" });
          return { status: 200, body: { message_id: "msg_b", unblocked: true } };
        },
      });
      expect(await within(timeline).findByText(/stopped sending to hank@globex\.com\. If the address works again, unblock it/)).toBeTruthy();
      fireEvent.click(within(timeline).getByRole("button", { name: "Unblock address" }));
      expect((await within(timeline).findByRole("alert")).textContent).toBe("This address cannot be unblocked.");
      refuse = false;
      fireEvent.click(within(timeline).getByRole("button", { name: "Unblock address" }));
      expect(await within(timeline).findByText(/no longer blocked\. You can send the reply again/)).toBeTruthy();
      expect(within(timeline).queryByRole("button", { name: "Unblock address" })).toBeNull();
      expect(within(timeline).queryByRole("alert")).toBeNull();
      expect(calls.some((c) => c.url.endsWith("/retry"))).toBe(false); // sending stays the person's own step
    });

    it("an agent is pointed to an admin; a viewer gets no actions", async () => {
      const agent = await show("agent", [BLOCKED]);
      expect(await within(agent.timeline).findByText(/an admin can unblock it/)).toBeTruthy();
      expect(within(agent.timeline).queryByRole("button", { name: "Unblock address" })).toBeNull();
      expect(within(agent.timeline).getByRole("button", { name: "Send again" })).toBeTruthy();
      cleanup(); vi.unstubAllGlobals();
      const viewer = await show("viewer", [BLOCKED]);
      expect(within(viewer.timeline).getByText("Not delivered")).toBeTruthy();
      expect(within(viewer.timeline).queryByRole("button")).toBeNull();
    });
  });
});
