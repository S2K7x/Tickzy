import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";

// T-608 (ADR-064): Settings › Data & privacy and the deletion banner.
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

const WS = SIGNED_IN.workspaces[0]!.workspace_id;
const workspace = { id: WS, name: "Acme Cloud", slug: "acme", issue_prefix: "ACME", region: "us", created_at: "2026-11-01T00:00:00Z", delete_after: null as string | null };
const hank = { id: "con_01JD0000000000000000000000", name: "Hank Scorpio", account_id: null, account_source: "auto", role_in_account: null, custom: {}, created_at: "", updated_at: "",
  identities: [{ id: "cid_1", kind: "email", external_key: "hank@globex.com" }, { id: "cid_2", kind: "slack", external_key: "T1:U1" }] };
const base = {
  "GET /v1/auth/session": { status: 200, body: SIGNED_IN },
  "GET /v1/notifications?limit=30": { status: 200, body: { data: [], unread_count: 0, next_cursor: null } },
  "GET /v1/workspaces/current": { status: 200, body: workspace },
  "GET /v1/contacts?limit=10&q=hank": { status: 200, body: { data: [hank], next_cursor: null } },
};
const as = (role: string) => ({ status: 200, body: { ...SIGNED_IN, workspaces: [{ ...SIGNED_IN.workspaces[0]!, role }] } });

describe("Settings › Data & privacy", () => {
  it("finds a person and erases them only after an explicit confirmation", async () => {
    const calls = mockApi({ ...base, [`POST /v1/contacts/${hank.id}/erase`]: { status: 200, body: { messages: 3, files: 1, issues: 1, identities: 2, events: 1 } } });
    await renderAt("/settings/privacy");
    fireEvent.change(await screen.findByLabelText("Find the person by name or email"), { target: { value: "hank" } });
    fireEvent.click(await screen.findByRole("button", { name: "Erase Hank Scorpio" }));
    const dialog = await screen.findByRole("dialog", { name: "Erase Hank Scorpio?" });
    const go = within(dialog).getByRole("button", { name: "Erase for good" }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    expect((await axe.run(dialog)).violations).toEqual([]);
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "I understand that this cannot be undone" }));
    fireEvent.click(go);
    expect(await screen.findByText("Erased: 3 messages, 1 file, 2 identities.")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ confirm: true });
  });

  it("saves a person's data as a file, and offers the workspace export as a plain download link", async () => {
    mockApi({ ...base, [`GET /v1/contacts/${hank.id}/export`]: { status: 200, body: { contact: { name: "Hank Scorpio" } } } });
    const blobs: Blob[] = [];
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: (b: Blob) => { blobs.push(b); return "blob:x"; }, revokeObjectURL: () => undefined }));
    await renderAt("/settings/privacy");
    fireEvent.change(await screen.findByLabelText("Find the person by name or email"), { target: { value: "hank" } });
    fireEvent.click(await screen.findByRole("button", { name: "Export the data of Hank Scorpio" }));
    await vi.waitFor(() => expect(blobs).toHaveLength(1));
    expect(JSON.parse(await blobs[0]!.text())).toEqual({ contact: { name: "Hank Scorpio" } });
    const link = screen.getByRole("link", { name: "Download the export" });
    expect(link.getAttribute("href")).toBe(`/v1/workspaces/current/export?workspace_id=${WS}`);
    expect(link.hasAttribute("download")).toBe(true);
  });

  it("deletes the workspace only with its name typed; then shows the date everywhere and lets an admin keep it", async () => {
    let after: string | null = null;
    const calls = mockApi({
      ...base,
      "GET /v1/workspaces/current": () => ({ status: 200, body: { ...workspace, delete_after: after } }),
      "POST /v1/workspaces/current/deletion": () => { after = "2027-01-15T10:00:00Z"; return { status: 201, body: { requested_at: "2027-01-01T10:00:00Z", delete_after: after } }; },
      "DELETE /v1/workspaces/current/deletion": () => { after = null; return { status: 204 }; },
    });
    await renderAt("/settings/privacy");
    fireEvent.click(await screen.findByRole("button", { name: "Delete workspace…" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Acme Cloud?" });
    const go = within(dialog).getByRole("button", { name: "Delete in 14 days" }) as HTMLButtonElement;
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Acme" } });
    expect(go.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Acme Cloud" } });
    fireEvent.click(go);
    expect(await screen.findByText(/This workspace and everything in it will be deleted on/)).toBeTruthy();
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ confirm_name: "Acme Cloud" });
    const main = screen.getByRole("main");
    expect((await axe.run(main)).violations).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Keep the workspace" }));
    await vi.waitFor(() => expect(screen.queryByText(/This workspace and everything in it will be deleted on/)).toBeNull());
  });

  it("is for admins; others still see that the workspace will be deleted", async () => {
    mockApi({ ...base, "GET /v1/auth/session": as("agent"), "GET /v1/workspaces/current": { status: 200, body: { ...workspace, delete_after: "2027-01-15T10:00:00Z" } } });
    await renderAt("/settings/privacy");
    expect(await screen.findByText("Only admins can export or erase data.")).toBeTruthy();
    expect(await screen.findByText("An admin can cancel this.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Keep it or export the data" })).toBeNull();
  });
});
