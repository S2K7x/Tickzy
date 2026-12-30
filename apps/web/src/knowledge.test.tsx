import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { mockApi, renderAt, SIGNED_IN } from "./test-utils.tsx";
import { READING_REFRESH_MS, sourceState, withScheme, type KnowledgeDocument, type KnowledgeSource } from "./lib/knowledge.ts";

// T-504b (ux-spec S8, ADR-063): the Knowledge screen.
beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const API = "/v1/knowledge/sources";
const sid = (n: number) => `kns_01JD000000000000000000000${n}`;
const source = (n: number, over: Partial<KnowledgeSource> = {}): KnowledgeSource => ({
  id: sid(n), kind: "website", name: `Docs ${n}`, url: `https://docs${n}.example.com/`, visibility: "public", status: "ready", error: null, can_sync: true, documents: 12,
  last_synced_at: new Date(Date.now() - 3 * 3600_000).toISOString(), last_run: { pages_read: 12, pages_skipped: 0, stopped: null, problems: [] }, created_at: "2026-12-28T00:00:00.000Z", ...over,
});
const doc = (n: number, over: Partial<KnowledgeDocument> = {}): KnowledgeDocument => ({
  id: `knd_${n}`, url: `https://docs1.example.com/p${n}`, title: `Page ${n}`, characters: 12345, passages: 3, changed_at: new Date(Date.now() - 2 * 86400_000).toISOString(), fetched_at: new Date().toISOString(), ...over,
});
const base = (role = "admin") => ({
  "GET /v1/auth/session": { status: 200, body: { ...SIGNED_IN, workspaces: [{ ...SIGNED_IN.workspaces[0]!, role }] } },
  "GET /v1/notifications?limit=30": { status: 200, body: { data: [], unread_count: 0, next_cursor: null } },
});
const listOf = (get: () => KnowledgeSource[], limit = 10) => ({ [`GET ${API}`]: () => ({ status: 200, body: { data: get(), limit } }) });
const refused = (status: number, message: string, details: unknown[] = []) => ({ status, body: { error: { code: "x", message, details, request_id: "req_1" } } });
const cardOf = async (name: string) => (await screen.findByRole("heading", { name })).closest("li")!;
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe("Knowledge", () => {
  it("starts empty, says that nothing uses the pages yet, and adds a website that is then read before your eyes", async () => {
    let list: KnowledgeSource[] = [];
    const calls = mockApi({
      ...base("agent"), ...listOf(() => list),
      [`POST ${API}`]: () => { list = [source(1, { name: "docs1.example.com", status: "pending", can_sync: false, documents: 0, last_synced_at: null, last_run: null })]; return { status: 201, body: list[0] }; },
    });
    await renderAt("/knowledge");
    expect(await screen.findByRole("heading", { name: "No websites yet" })).toBeTruthy();
    expect(screen.getByText(/AI answers that use them are still being built/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add website" }));
    const dialog = screen.getByRole("dialog", { name: "Add website" });
    const submit = within(dialog).getByRole("button", { name: "Add website" });
    fireEvent.click(submit);
    expect(within(dialog).getByRole("alert").textContent).toBe("Enter the address of the website.");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect((within(dialog).getByRole("radio", { name: /Customers and team/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("Address"), { target: { value: " docs1.example.com " } });
    fireEvent.click(within(dialog).getByRole("radio", { name: /Team only/ }));
    expect((await axe.run(dialog)).violations).toEqual([]);
    fireEvent.click(submit);

    const row = await cardOf("docs1.example.com");
    expect(screen.queryByRole("dialog")).toBeNull();
    // Without a name the API uses the site's own; nothing is sent for it.
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({ url: "https://docs1.example.com", visibility: "internal" });
    expect(within(row).getByRole("status").textContent).toBe("Waiting to start");
    expect(within(row).getByText("Not yet")).toBeTruthy();
    expect((within(row).getByRole("button", { name: /^Read again/ }) as HTMLButtonElement).disabled).toBe(true);

    list = [{ ...list[0]!, status: "syncing", documents: 4 }];
    await tick(READING_REFRESH_MS + 100);
    expect(within(row).getByRole("status").textContent).toBe("Reading…");
    expect(within(row).getByText("4 so far")).toBeTruthy();
    list = [source(1, { name: "docs1.example.com", documents: 7 })];
    await tick(READING_REFRESH_MS + 100);
    expect(within(row).getByRole("status").textContent).toBe("Up to date");
    expect(within(row).getByText("7")).toBeTruthy();
    expect(within(row).getByText("3h ago")).toBeTruthy();
    // Done: no more frequent looking.
    const n = calls.length;
    await tick(READING_REFRESH_MS * 3);
    expect(calls.length).toBe(n);
  });

  it("shows the API's reason for refusing an address and keeps what was typed", async () => {
    mockApi({ ...base(), ...listOf(() => []), [`POST ${API}`]: refused(422, "Invalid request", [{ path: "url", issue: "The address must start with https://" }]) });
    await renderAt("/knowledge");
    fireEvent.click(await screen.findByRole("button", { name: "Add website" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Address"), { target: { value: "http://docs.example.com" } });
    fireEvent.change(within(dialog).getByLabelText("Name (optional)"), { target: { value: "Docs" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add website" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Invalid request: The address must start with https://");
    expect((within(dialog).getByLabelText("Address") as HTMLInputElement).value).toBe("http://docs.example.com");
  });

  it("says what was left out and why; a failed run says that earlier pages are kept", async () => {
    const problems = [
      { url: "https://docs1.example.com/private", reason: "robots", message: "The site's robots.txt does not allow reading it" },
      { url: "https://docs1.example.com/long", reason: "cut", message: "The page is very long; only its first part was read" },
      { url: "javascript:alert(1)", reason: "http_404", message: "The site answered with error 404" },
    ];
    mockApi({
      ...base(),
      ...listOf(() => [
        source(1, { last_run: { pages_read: 500, pages_skipped: 60, stopped: "page_limit", problems } }),
        source(2, { status: "failed", error: { code: "timeout", message: "The site took too long to answer" }, documents: 1, last_run: { pages_read: 1, pages_skipped: 3, stopped: "time_limit", problems } }),
        source(3, { status: "failed", error: { code: "robots", message: "The site's robots.txt does not allow reading it" }, documents: 0, last_synced_at: null, last_run: null }),
        source(4, { status: "syncing", can_sync: true }),
        source(5),
      ]),
    });
    await renderAt("/knowledge");
    const one = await cardOf("Docs 1");
    expect(within(one).getByText(/has more pages than Tickzy reads/)).toBeTruthy();
    expect(within(one).getByText("60 pages not read, 1 page read in part")).toBeTruthy();
    const list = within(one).getByRole("list", { name: "Pages with problems", hidden: true });
    expect(list.textContent).toContain("robots.txt does not allow reading it");
    expect(within(one).getByText("Only the first 2 are listed.")).toBeTruthy();
    // Only web addresses become links, and the site does not learn where the visitor came from.
    const links = within(list).getAllByRole("link", { hidden: true });
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://docs1.example.com/private", "https://docs1.example.com/long"]);
    expect(links[0]!.getAttribute("rel")).toBe("noopener noreferrer");

    const two = await cardOf("Docs 2");
    expect(within(two).getByRole("status").textContent).toBe("Could not be read");
    expect(within(two).getByText("The site took too long to answer. The 1 page read before is kept.")).toBeTruthy();
    // What an earlier run left out says nothing about the one that failed.
    expect(two.querySelector("details")).toBeNull();
    const three = await cardOf("Docs 3");
    expect(within(three).getByText("The site's robots.txt does not allow reading it.")).toBeTruthy();
    expect(within(three).queryByRole("link", { name: /Show pages/ })).toBeNull();
    // A run that died can be started again; it is not shown as still going.
    const four = await cardOf("Docs 4");
    expect(within(four).getByRole("status").textContent).toBe("Interrupted");
    expect((within(four).getByRole("button", { name: "Read again Docs 4" }) as HTMLButtonElement).disabled).toBe(false);
    expect((await cardOf("Docs 5")).querySelector("details")).toBeNull();
    expect((await axe.run(screen.getByRole("main"))).violations).toEqual([]);
  });

  it("reads again, renames, changes who may see it, and removes after confirmation", async () => {
    let list = [source(1), source(2)];
    let busy = true;
    const path = `${API}/${sid(1)}`;
    const calls = mockApi({
      ...base(), ...listOf(() => list),
      [`POST ${path}/sync`]: () => {
        if (busy) { busy = false; return refused(409, "This source is already being read"); }
        list = [source(1, { status: "pending", can_sync: false }), source(2)];
        return { status: 202, body: list[0] };
      },
      [`PATCH ${path}`]: (_u, init) => { list = [{ ...source(1), ...JSON.parse(String(init.body)) }, source(2)]; return { status: 200, body: list[0] }; },
      [`DELETE ${path}`]: () => { list = [source(2)]; return { status: 204 }; },
      [`GET ${path}/documents?limit=50`]: { status: 200, body: { data: [doc(1)], next_cursor: null } },
    });
    const { router } = await renderAt(`/knowledge?source=${sid(1)}`);
    const row = await cardOf("Docs 1");
    fireEvent.click(within(row).getByRole("button", { name: "Read again Docs 1" }));
    expect((await within(row).findByRole("alert")).textContent).toBe("This source is already being read");
    fireEvent.click(within(row).getByRole("button", { name: "Read again Docs 1" }));
    await waitFor(() => expect(within(row).getByRole("status").textContent).toBe("Waiting to start"));
    expect(within(row).queryByRole("alert")).toBeNull();
    // Pages of an earlier run are not "so far".
    expect(within(row).getByText("12")).toBeTruthy();

    fireEvent.click(within(row).getByRole("button", { name: "Edit Docs 1" }));
    const dialog = screen.getByRole("dialog", { name: "Edit Docs 1" });
    expect(within(dialog).queryByLabelText("Address")).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: " " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(within(dialog).getByRole("alert").textContent).toBe("Give the website a name.");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: " Help centre " } });
    fireEvent.click(within(dialog).getByRole("radio", { name: /Team only/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    const renamed = await cardOf("Help centre");
    expect(calls.find((c) => c.method === "PATCH")!.body).toEqual({ name: "Help centre", visibility: "internal" });
    expect(within(renamed).getByText("Team only")).toBeTruthy();

    fireEvent.click(within(renamed).getByRole("button", { name: "Remove Help centre" }));
    const ask = within(renamed).getByRole("group", { name: "Remove Help centre?" });
    expect(ask.textContent).toContain("the 12 pages read from it");
    expect(document.activeElement?.textContent).toBe("Keep it");
    fireEvent.click(within(ask).getByRole("button", { name: "Keep it" }));
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(within(renamed).getByRole("button", { name: "Remove Help centre" }));
    fireEvent.click(within(renamed).getByRole("button", { name: "Remove website" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Help centre" })).toBeNull());
    await waitFor(() => expect(router.state.location.search).toEqual({}));
    expect(screen.getByRole("heading", { name: "Docs 2" })).toBeTruthy();
  });

  it("a refusal to remove is shown, and gone once something else works", async () => {
    let list = [source(1)];
    mockApi({
      ...base(), ...listOf(() => list),
      [`DELETE ${API}/${sid(1)}`]: refused(500, "Something went wrong"),
      [`POST ${API}/${sid(1)}/sync`]: () => { list = [source(1, { status: "pending", can_sync: false })]; return { status: 202, body: list[0] }; },
    });
    await renderAt("/knowledge");
    const row = await cardOf("Docs 1");
    fireEvent.click(within(row).getByRole("button", { name: "Remove Docs 1" }));
    fireEvent.click(within(row).getByRole("button", { name: "Remove website" }));
    expect((await within(row).findByRole("alert")).textContent).toBe("Something went wrong");
    expect(within(row).getByRole("button", { name: "Remove Docs 1" })).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Read again Docs 1" }));
    await waitFor(() => expect(within(row).getByRole("status").textContent).toBe("Waiting to start"));
    expect(within(row).queryByRole("alert")).toBeNull();
  });

  it("lists the pages of the website named in the address bar, in parts, and looks again when a run ends", async () => {
    let list = [source(1), source(2)];
    let title = "Page 1";
    const path = `${API}/${sid(1)}/documents?limit=50`;
    mockApi({
      ...base(), ...listOf(() => list),
      [`GET ${path}`]: () => ({ status: 200, body: { data: [doc(1, { title })], next_cursor: "a+b" } }),
      [`GET ${path}&cursor=a%2Bb`]: { status: 200, body: { data: [doc(2, { title: "" })], next_cursor: null } },
    });
    const { router, queryClient } = await renderAt("/knowledge");
    fireEvent.click(within(await cardOf("Docs 1")).getByRole("link", { name: "Show pages Docs 1" }));
    const pages = await screen.findByRole("list", { name: "Pages of Docs 1" });
    expect(router.state.location.search).toEqual({ source: sid(1) });
    expect(pages.textContent).toContain("12,345 characters · text last changed 2d ago");
    fireEvent.click(screen.getByRole("button", { name: "Show more pages" }));
    expect(await within(pages).findByText("Untitled page")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show more pages" })).toBeNull();
    title = "Page 1, rewritten";
    list = [source(1, { last_synced_at: new Date().toISOString() }), source(2)];
    await act(() => queryClient.invalidateQueries({ queryKey: ["knowledge", SIGNED_IN.workspaces[0]!.workspace_id, "sources"] }));
    expect(await screen.findByText("Page 1, rewritten")).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "Hide pages Docs 1" }));
    await waitFor(() => expect(screen.queryByRole("list", { name: "Pages of Docs 1" })).toBeNull());
  });

  it("offers no more than the limit", async () => {
    mockApi({ ...base(), ...listOf(() => [source(1), source(2)], 2) });
    await renderAt("/knowledge");
    expect(await screen.findByText("2 of 2 websites. Remove one to add another.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add website" })).toBeNull();
  });

  it.each(["collaborator", "viewer"])("a %s is told who can, and nothing is asked of the API", async (role) => {
    const calls = mockApi(base(role));
    await renderAt("/knowledge");
    expect(await screen.findByText("Only admins and agents can manage knowledge.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add website" })).toBeNull();
    expect(calls.some((c) => c.url.startsWith(API))).toBe(false);
  });

  it("says when the list could not be loaded", async () => {
    mockApi({ ...base(), [`GET ${API}`]: refused(500, "Something went wrong") });
    await renderAt("/knowledge");
    expect((await screen.findByRole("alert")).textContent).toBe("Something went wrong");
    expect(screen.queryByRole("heading", { name: "No websites yet" })).toBeNull();
  });
});

describe("helpers", () => {
  it("adds https:// only where no scheme was typed", () => {
    expect(["docs.acme.com/x", " https://a.com ", "http://a.com", "a.com:8443", ""].map(withScheme)).toEqual(["https://docs.acme.com/x", "https://a.com", "http://a.com", "https://a.com:8443", ""]);
  });
  it("tells a run that died from one in progress", () => {
    expect(sourceState({ status: "pending", can_sync: false })).toBe("waiting");
    expect(sourceState({ status: "syncing", can_sync: false })).toBe("reading");
    expect(sourceState({ status: "pending", can_sync: true })).toBe("interrupted");
    expect(sourceState({ status: "failed", can_sync: true })).toBe("failed");
  });
});
