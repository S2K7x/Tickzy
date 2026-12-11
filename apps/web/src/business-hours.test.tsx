import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";
import { checkDraft, draftFrom, draftToBody, newDraft, previewSchedule, weekSummary, type Schedule } from "./lib/business-hours.ts";

// T-403a: Settings › Business hours (FR-5.1, ux-spec S10): weekly grid, holidays/special hours, time zone, preview.
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const FRI_4PM_LONDON = Date.parse("2026-12-11T16:00:00Z"); // London is on GMT in December
const nine2five = [{ start: "09:00", end: "17:00" }];
const SCHEDULE: Schedule = {
  id: "bsc_01JD0000000000000000000001", name: "London support", timezone: "Europe/London",
  weekly: { mon: nine2five, tue: nine2five, wed: nine2five, thu: nine2five, fri: nine2five, sat: [], sun: [] },
  overrides: [{ date: "2026-12-25", name: "Christmas Day", hours: [] }, { date: "2026-12-24", hours: [{ start: "09:00", end: "12:00" }] }],
  archived: false, updated_at: "2026-12-09T10:00:00.000Z",
};

describe("business hours helpers", () => {
  it("round-trips a schedule; 00:00 as a closing time is midnight (the API's 24:00); dates sorted, blank names left out", () => {
    const d = draftFrom({ ...SCHEDULE, weekly: { ...SCHEDULE.weekly, sat: [{ start: "10:00", end: "24:00" }] } });
    expect(d.weekly.sat).toEqual([{ start: "10:00", end: "00:00" }]);
    expect(d.overrides.map((o) => o.closed)).toEqual([true, false]);
    const body = draftToBody(d);
    expect(body.weekly.sat).toEqual([{ start: "10:00", end: "24:00" }]);
    expect(body.overrides).toEqual([
      { date: "2026-12-24", hours: [{ start: "09:00", end: "12:00" }] },
      { date: "2026-12-25", name: "Christmas Day", hours: [] },
    ]);
    expect(checkDraft(d).problems).toEqual([]);
  });

  it("summarises the week by grouping days with the same hours", () => {
    expect(weekSummary(SCHEDULE.weekly)).toBe("Mon–Fri 09:00–17:00 · Sat–Sun closed");
    expect(weekSummary({ ...SCHEDULE.weekly, wed: [{ start: "09:00", end: "12:00" }, { start: "13:00", end: "17:00" }] }))
      .toBe("Mon–Tue 09:00–17:00 · Wed 09:00–12:00, 13:00–17:00 · Thu–Fri 09:00–17:00 · Sat–Sun closed");
  });

  it("explains every problem in plain words, using the server's own rules", () => {
    const d = newDraft("Europe/London");
    expect(d.weekly.mon).toEqual(nine2five);
    expect(d.weekly.sun).toEqual([]);
    expect(checkDraft(d).problems).toEqual(["Give the schedule a name."]);
    expect(checkDraft(d).definition).not.toBeNull(); // the preview still works while the name is missing
    const bad = {
      ...d, name: "x",
      weekly: { ...d.weekly, mon: [{ start: "17:00", end: "09:00" }], tue: [{ start: "", end: "10:00" }] },
      overrides: [{ date: "", name: "", closed: true, hours: [] }, { date: "2026-12-25", name: "", closed: true, hours: [] }, { date: "2026-12-25", name: "", closed: false, hours: [{ start: "12:00", end: "11:00" }] }],
    };
    const { problems, definition } = checkDraft(bad);
    expect(definition).toBeNull();
    expect(problems).toContain("Monday, hours 1: start must be before end (split overnight hours at midnight).");
    expect(problems).toContain("Tuesday, hours 1: enter a start and an end time.");
    expect(problems).toContain("Date 1: enter a date.");
    expect(problems).toContain("2026-12-25, hours 1: start must be before end (split overnight hours at midnight).");
    expect(problems).toContain("Each date can be listed only once.");
    const closed = { ...d, name: "x", weekly: Object.fromEntries(Object.keys(d.weekly).map((k) => [k, []])) as unknown as typeof d.weekly };
    expect(checkDraft(closed).problems).toEqual(["Open at least one hour a week."]);
  });

  it("previews the next 7 days and example deadlines with the SLA engine (weekend and holidays skipped)", () => {
    const def = checkDraft(draftFrom(SCHEDULE)).definition!;
    const p = previewSchedule(def, FRI_4PM_LONDON);
    expect(p.openNow).toBe(true);
    expect(new Date(p.nextChange!).toISOString()).toBe("2026-12-11T17:00:00.000Z");
    // Open around the clock: no closing time within the two-week horizon (found by T-403b-2's browser check).
    const always = previewSchedule({ ...def, weekly: Object.fromEntries(Object.keys(def.weekly).map((k) => [k, [{ start: "00:00", end: "24:00" }]])) as typeof def.weekly, overrides: [] }, FRI_4PM_LONDON);
    expect(always.openNow).toBe(true);
    expect(always.nextChange).toBeNull();
    expect(p.days.map((d) => `${d.label}: ${d.hours}${d.note ? ` (${d.note})` : ""}`)).toEqual([
      "Fri 11 Dec: 09:00–17:00", "Sat 12 Dec: Closed", "Sun 13 Dec: Closed", "Mon 14 Dec: 09:00–17:00",
      "Tue 15 Dec: 09:00–17:00", "Wed 16 Dec: 09:00–17:00", "Thu 17 Dec: 09:00–17:00",
    ]);
    expect(p.weekMinutes).toBe(5 * 8 * 60);
    // 1 h: Friday 17:00. 4 h: 1 h on Friday + 3 h Monday → Monday 12:00. 24 h = three working days.
    expect(p.examples.map((e) => [e.label, new Date(e.due!).toISOString()])).toEqual([
      ["1 hour", "2026-12-11T17:00:00.000Z"], ["4 hours", "2026-12-14T12:00:00.000Z"],
      ["8 hours", "2026-12-14T16:00:00.000Z"], ["24 hours", "2026-12-16T16:00:00.000Z"],
    ]);
    // Christmas week: 24 Dec is a short day, 25 Dec closed (named).
    const xmas = previewSchedule(def, Date.parse("2026-12-23T18:00:00Z"));
    expect(xmas.openNow).toBe(false);
    expect(xmas.days.slice(0, 3).map((d) => `${d.label}: ${d.hours}${d.note ? ` (${d.note})` : ""}`)).toEqual([
      "Wed 23 Dec: 09:00–17:00", "Thu 24 Dec: 09:00–12:00 (Special hours)", "Fri 25 Dec: Closed (Christmas Day)",
    ]);
    expect(new Date(xmas.examples[1]!.due!).toISOString()).toBe("2026-12-28T10:00:00.000Z"); // 3 h on the 24th + 1 h Monday
    const unnamed = previewSchedule({ ...def, overrides: [{ date: "2026-12-14", hours: [] }] }, FRI_4PM_LONDON);
    expect(unnamed.days[3]).toMatchObject({ hours: "Closed", note: "Holiday" });
    // New York in summer: hours are local wall-clock time (UTC−4).
    const ny = previewSchedule({ ...def, timezone: "America/New_York", overrides: [] }, Date.parse("2026-07-06T12:00:00Z"));
    expect(ny.openNow).toBe(false);
    expect(new Date(ny.nextChange!).toISOString()).toBe("2026-07-06T13:00:00.000Z");
  });
});

const WS = SIGNED_IN.workspaces[0]!.workspace_id;
const base = {
  "GET /v1/auth/session": { status: 200, body: SIGNED_IN },
  "GET /v1/notifications?limit=30": { status: 200, body: { data: [], unread_count: 0, next_cursor: null } },
};

describe("Settings › Business hours", () => {
  it("lists schedules with a week summary; the empty state says targets count calendar time", async () => {
    mockApi({ ...base, "GET /v1/business-schedules": { status: 200, body: { data: [SCHEDULE] } } });
    await renderAt("/settings/business-hours");
    const row = (await screen.findByRole("heading", { name: "London support", level: 3 })).closest("li")!;
    expect(within(row).getByText("Mon–Fri 09:00–17:00 · Sat–Sun closed")).toBeTruthy();
    expect(within(row).getByText("Europe/London")).toBeTruthy();
    expect(within(row).getByText("2 holidays or special days")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Business hours" }).getAttribute("aria-current")).toBe("page");
    const main = screen.getByRole("heading", { name: "Business hours", level: 2 }).closest("div")!.parentElement!.parentElement!;
    expect((await axe.run(main)).violations).toEqual([]);
    cleanup();
    mockApi({ ...base, "GET /v1/business-schedules": { status: 200, body: { data: [] } } });
    await renderAt("/settings/business-hours");
    expect(await screen.findByText(/every SLA target counts calendar time/)).toBeTruthy();
  });

  it("is for admins only", async () => {
    const calls = mockApi({ ...base, "GET /v1/auth/session": { status: 200, body: { ...SIGNED_IN, workspaces: [{ ...SIGNED_IN.workspaces[0]!, role: "agent" }] } } });
    await renderAt("/settings/business-hours");
    expect(await screen.findByText("Only admins can change business hours.")).toBeTruthy();
    expect(calls.some((c) => c.url.startsWith("/v1/business-schedules"))).toBe(false);
  });

  it("creates a schedule: template hours, time zone, a holiday, live preview; problems block saving", async () => {
    vi.useFakeTimers({ now: FRI_4PM_LONDON, toFake: ["Date"] });
    let created: unknown = null;
    const calls = mockApi({
      ...base,
      "GET /v1/business-schedules": () => ({ status: 200, body: { data: created ? [{ ...SCHEDULE, ...(created as object), id: "bsc_01JD0000000000000000000002" }] : [] } }),
      "POST /v1/business-schedules": (_u, init) => { created = JSON.parse(String(init.body)); return { status: 201, body: { ...SCHEDULE, ...(created as object) } }; },
    });
    const { router } = await renderAt("/settings/business-hours");
    fireEvent.click(await screen.findByRole("link", { name: "New schedule" }));
    await screen.findByRole("heading", { name: "New schedule", level: 2 });
    expect(router.state.location.search).toEqual({ schedule: "new" });
    fireEvent.change(screen.getByRole("combobox", { name: /Time zone/ }), { target: { value: "Europe/London" } });
    // Template: Monday–Friday 09:00–17:00.
    expect((screen.getByRole("checkbox", { name: "Monday" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Saturday" }) as HTMLInputElement).checked).toBe(false);
    const preview = screen.getByRole("complementary", { name: "Preview" });
    expect(within(preview).getByText("Open now")).toBeTruthy();
    expect(within(preview).getByText("40 hours open in the next 7 days.")).toBeTruthy();
    expect(within(preview).getByText("Mon 14 Dec, 12:00")).toBeTruthy(); // 4-hour target

    // An invalid change: the preview waits, saving lists the problem and sends nothing.
    fireEvent.change(screen.getByLabelText("Monday closes"), { target: { value: "08:00" } });
    expect(within(preview).getByText("The preview appears once the hours are valid.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create schedule" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Give the schedule a name.");
    expect(alert.textContent).toContain("Monday, hours 1: start must be before end");
    expect(calls.some((c) => c.method === "POST")).toBe(false);

    fireEvent.change(screen.getByLabelText("Monday closes"), { target: { value: "17:00" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "  London support " } });
    // Saturday mornings, split Wednesday, and a holiday.
    fireEvent.click(screen.getByRole("checkbox", { name: "Saturday" }));
    fireEvent.change(screen.getByLabelText("Saturday closes"), { target: { value: "13:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Add hours on Wednesday" }));
    fireEvent.change(screen.getByLabelText("Wednesday closes (1)"), { target: { value: "12:00" } });
    fireEvent.change(screen.getByLabelText("Wednesday opens (2)"), { target: { value: "13:00" } });
    fireEvent.change(screen.getByLabelText("Wednesday closes (2)"), { target: { value: "17:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Add a date" }));
    fireEvent.change(screen.getByLabelText("Date"), { target: { value: "2026-12-14" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Name (optional)" }), { target: { value: "Company day" } });
    expect(within(preview).getByText("· Company day")).toBeTruthy();
    // Sat 09–13 counts now; Monday is closed: 1 h Friday + 3 h Saturday → Saturday 12:00.
    expect(within(preview).getByText("Sat 12 Dec, 12:00")).toBeTruthy();
    expect((await axe.run(screen.getByRole("heading", { name: "New schedule" }).closest("div")!.parentElement!)).violations).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Create schedule" }));
    await screen.findByRole("heading", { name: "London support", level: 3 });
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.headers["tickzy-workspace"]).toBe(WS);
    expect(post.body).toEqual({
      name: "London support", timezone: "Europe/London",
      weekly: {
        mon: nine2five, tue: nine2five, wed: [{ start: "09:00", end: "12:00" }, { start: "13:00", end: "17:00" }], thu: nine2five, fri: nine2five,
        sat: [{ start: "09:00", end: "13:00" }], sun: [],
      },
      overrides: [{ date: "2026-12-14", name: "Company day", hours: [] }],
    });
    expect(router.state.location.search).toEqual({});
  });

  it("edits a schedule (whole definition sent) and shows the server's refusal when archiving one a policy uses", async () => {
    const calls = mockApi({
      ...base,
      "GET /v1/business-schedules": { status: 200, body: { data: [SCHEDULE] } },
      [`PATCH /v1/business-schedules/${SCHEDULE.id}`]: (_u, init) => {
        const body = JSON.parse(String(init.body));
        return body.archived
          ? { status: 409, body: { error: { code: "conflict", message: 'This schedule is used by "Enterprise". Change those policies first.', request_id: "req_1" } } }
          : { status: 200, body: { ...SCHEDULE, ...body } };
      },
    });
    await renderAt(`/settings/business-hours?schedule=${SCHEDULE.id}`);
    await screen.findByRole("heading", { name: "Edit London support", level: 2 });
    expect(screen.getByText(/moves the deadlines of running SLA timers/)).toBeTruthy();
    const save = screen.getByRole("button", { name: "Save schedule" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true); // nothing changed yet
    expect((screen.getByRole("checkbox", { name: "Closed all day on 2026-12-25" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Closed all day on 2026-12-24" }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText("2026-12-24 closes") as HTMLInputElement).value).toBe("12:00");
    fireEvent.click(screen.getByRole("checkbox", { name: "Friday" }));
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    fireEvent.click(save);
    await screen.findByRole("heading", { name: "London support", level: 3 });
    const patch = calls.find((c) => c.method === "PATCH")!;
    expect((patch.body as { weekly: Record<string, unknown> }).weekly.fri).toEqual([]);
    expect((patch.body as { overrides: unknown[] }).overrides).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Archive London support" }));
    fireEvent.click(screen.getByRole("button", { name: "Archive schedule" }));
    expect((await screen.findByRole("alert")).textContent).toBe('This schedule is used by "Enterprise". Change those policies first.');
    await waitFor(() => expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(2));
  });

  it("an unknown or archived schedule in the URL says so", async () => {
    mockApi({ ...base, "GET /v1/business-schedules": { status: 200, body: { data: [] } } });
    await renderAt("/settings/business-hours?schedule=bsc_01JD0000000000000000000009");
    expect(await screen.findByText("This schedule doesn't exist or was archived.")).toBeTruthy();
  });
});
