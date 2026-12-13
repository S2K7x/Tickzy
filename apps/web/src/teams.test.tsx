import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";
import type { Team } from "./lib/taxonomy.ts";

// T-404a (ADR-050): Settings › Teams — members and assignment strategy.
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const M = (n: number, name: string, role = "agent", status = "active") => ({
  id: `mem_01JD000000000000000000000${n}`, user_id: `usr_01JD000000000000000000000${n}`, name, email: `${name.toLowerCase()}@acme.test`, role, status, joined_at: "2026-12-01T00:00:00.000Z",
});
const MAYA = M(1, "Maya", "admin"); const BEN = M(2, "Ben"); const NONAME = { ...M(6, "Nameless"), name: "" }; const CARA = M(3, "Cara"); const VIC = M(4, "Vic", "viewer"); const OLD = M(5, "Olaf", "agent", "deactivated");
const MEMBERS = [MAYA, BEN, CARA, VIC, OLD, NONAME];
const base = {
  "GET /v1/auth/session": { status: 200, body: SIGNED_IN },
  "GET /v1/notifications?limit=30": { status: 200, body: { data: [], unread_count: 0, next_cursor: null } },
  "GET /v1/members": { status: 200, body: { data: MEMBERS } },
};

describe("Settings › Teams", () => {
  it("lists teams with strategy and members, and creates a round-robin team from assignable members only", async () => {
    let list: Team[] = [{ id: "tm_01JD0000000000000000000001", name: "Billing", assignment_strategy: "manual", member_ids: [BEN.id, OLD.id] }];
    const calls = mockApi({
      ...base,
      "GET /v1/teams": () => ({ status: 200, body: { data: list } }),
      "POST /v1/teams": (_u, init) => {
        const b = JSON.parse(String(init.body));
        list = [...list, { id: "tm_01JD0000000000000000000002", ...b }];
        return { status: 201, body: list.at(-1) };
      },
    });
    await renderAt("/settings/teams");
    const row = (await screen.findByRole("heading", { name: "Billing" })).closest("li")!;
    expect(within(row).getByText("Manual · 2 members")).toBeTruthy();
    expect(within(row).getByText("Ben, Olaf")).toBeTruthy();
    expect(within(row).getByText("1 deactivated member is skipped when assigning.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Teams" }).getAttribute("aria-current")).toBe("page");

    fireEvent.click(screen.getByRole("button", { name: "New team" }));
    const form = screen.getByRole("form", { name: "New team" });
    // Viewers and deactivated people can't be team members.
    expect(within(form).queryByRole("checkbox", { name: /Vic/ })).toBeNull();
    expect(within(form).queryByRole("checkbox", { name: /Olaf/ })).toBeNull();
    // Someone without a name yet is shown by email.
    expect(within(form).getByRole("checkbox", { name: "nameless@acme.test" })).toBeTruthy();
    fireEvent.click(within(form).getByRole("button", { name: "Create team" }));
    expect(await within(form).findByText("Give the team a name.")).toBeTruthy();
    fireEvent.change(within(form).getByRole("textbox", { name: "Name" }), { target: { value: "  Tier 2 " } });
    fireEvent.click(within(form).getByRole("radio", { name: /Round-robin/ }));
    fireEvent.click(within(form).getByRole("checkbox", { name: "Ben" }));
    fireEvent.click(within(form).getByRole("checkbox", { name: "Cara" }));
    expect((await axe.run(screen.getByRole("main"))).violations).toEqual([]);
    fireEvent.click(within(form).getByRole("button", { name: "Create team" }));
    const created = (await screen.findByRole("heading", { name: "Tier 2" })).closest("li")!;
    expect(within(created).getByText("Round-robin · 2 members")).toBeTruthy();
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ name: "Tier 2", assignment_strategy: "round_robin", member_ids: [BEN.id, CARA.id] });
  });

  it("edits a team (a deactivated member can be removed and is dropped on save), archives with confirmation, shows API errors", async () => {
    let list: Team[] = [{ id: "tm_01JD0000000000000000000001", name: "Billing", assignment_strategy: "manual", member_ids: [BEN.id, OLD.id] }];
    let conflict = true;
    const calls = mockApi({
      ...base,
      "GET /v1/teams": () => ({ status: 200, body: { data: list } }),
      "PATCH /v1/teams/tm_01JD0000000000000000000001": (_u, init) => {
        const b = JSON.parse(String(init.body));
        if (b.archived) { list = []; return { status: 200, body: {} }; }
        if (conflict) { conflict = false; return { status: 409, body: { error: { code: "conflict", message: 'A team named "Support" already exists', request_id: "req_1" } } }; }
        list = [{ ...list[0]!, ...b }];
        return { status: 200, body: list[0] };
      },
    });
    await renderAt("/settings/teams");
    fireEvent.click(await screen.findByRole("button", { name: "Edit Billing" }));
    const form = screen.getByRole("form", { name: "Edit Billing" });
    expect((within(form).getByRole("checkbox", { name: "Olaf (deactivated)" }) as HTMLInputElement).checked).toBe(true);
    fireEvent.change(within(form).getByRole("textbox", { name: "Name" }), { target: { value: "Support" } });
    fireEvent.click(within(form).getByRole("checkbox", { name: "Cara" }));
    fireEvent.click(within(form).getByRole("button", { name: "Save team" }));
    expect(await within(form).findByText('A team named "Support" already exists')).toBeTruthy();
    fireEvent.click(within(form).getByRole("button", { name: "Save team" }));
    await screen.findByRole("heading", { name: "Support" });
    expect(calls.filter((c) => c.method === "PATCH").at(-1)!.body).toEqual({ name: "Support", assignment_strategy: "manual", member_ids: [BEN.id, CARA.id] });

    fireEvent.click(screen.getByRole("button", { name: "Archive Support" }));
    expect(screen.getByText(/Issues already on the team keep it/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Archive team" }));
    expect(await screen.findByText("No teams yet")).toBeTruthy();
    expect(calls.filter((c) => c.method === "PATCH").at(-1)!.body).toEqual({ archived: true });
  });

  it("tells non-admins that only admins change teams", async () => {
    mockApi({ ...base, "GET /v1/auth/session": { status: 200, body: { ...SIGNED_IN, workspaces: [{ ...SIGNED_IN.workspaces[0]!, role: "agent" }] } }, "GET /v1/teams": { status: 200, body: { data: [] } } });
    await renderAt("/settings/teams");
    await waitFor(() => expect(screen.getByText("Only admins can change teams.")).toBeTruthy());
  });
});
