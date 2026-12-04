// @ts-check
import { afterEach, describe, expect, it, vi } from "vitest";
import { asIdentity, mount } from "./frame.js";

/** T-308b: the widget frame — rendering is text-only, only the parent may drive it, tokens persist, errors are honest. */
const KEY = "wk_abcdefghijklmnopqrstuvwxyz";
const session = (over = {}) => ({ visitor_token: "tok-1", verified: false, widget: { name: "Acme support", greeting: "Hi there" }, messages: [], ...over });

/** @param {Record<string, (body: any) => { status: number, body?: any }>} routes */
function fakeFetch(routes) {
  /** @type {{ method: string, url: string, headers: Record<string, string>, body: any }[]} */
  const calls = [];
  const fn = vi.fn(async (/** @type {string} */ url, /** @type {RequestInit} */ init = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method ?? "GET", url, headers: /** @type {Record<string, string>} */ (init.headers), body });
    const route = routes[`${init.method ?? "GET"} ${url.split("?")[0]}`];
    const r = route ? route(body) : { status: 404, body: null };
    return /** @type {Response} */ ({ status: r.status, json: async () => r.body ?? null });
  });
  return { fn: /** @type {typeof fetch} */ (/** @type {unknown} */ (fn)), calls };
}
/** A window whose parent is another object (= framed), with a postMessage spy. */
function framedWin() {
  const parent = { postMessage: vi.fn() };
  const win = { parent, crypto: window.crypto, localStorage: window.localStorage, addEventListener: window.addEventListener.bind(window) };
  return { win: /** @type {Window} */ (/** @type {unknown} */ (win)), parent };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => { document.body.replaceChildren(); localStorage.clear(); vi.restoreAllMocks(); });

describe("widget frame", () => {
  it("standalone: starts at once, shows the greeting and renders bodies as text (never HTML)", async () => {
    const { fn, calls } = fakeFetch({ "POST /widget/v1/session": () => ({ status: 200, body: session({ messages: [{ id: "m1", from: "team", author: "Alice", body: "<img src=x onerror=alert(1)>", created_at: "" }] }) }) });
    mount({ doc: document, win: window, key: KEY, fetchFn: fn });
    await flush();
    expect(calls[0]).toMatchObject({ method: "POST", url: "/widget/v1/session", body: {}, headers: { "tickzy-widget-key": KEY } });
    expect(document.querySelector(".tz-title")?.textContent).toBe("Acme support");
    expect(document.querySelector(".tz-greeting")?.textContent).toBe("Hi there");
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector(".tz-team .tz-body")?.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(localStorage.getItem(`tickzy:${KEY}`)).toBe("tok-1");
  });

  it("framed: waits for the loader's init, ignores messages from anything but the parent, sends the identity", async () => {
    const { fn, calls } = fakeFetch({ "POST /widget/v1/session": () => ({ status: 200, body: session({ verified: true }) }) });
    const { win, parent } = framedWin();
    mount({ doc: document, win, key: KEY, fetchFn: fn });
    expect(parent.postMessage).toHaveBeenCalledWith({ type: "tickzy:ready" }, "*");
    expect(calls).toHaveLength(0);
    const identity = { user_id: "u1", user_hash: "a".repeat(64), email: "dana@globex.com" };
    window.dispatchEvent(new MessageEvent("message", { data: { type: "tickzy:init", identity }, source: window }));
    await flush();
    expect(calls).toHaveLength(0); // not from the parent
    window.dispatchEvent(new MessageEvent("message", { data: { type: "tickzy:init", identity }, source: /** @type {any} */ (parent) }));
    await flush();
    expect(calls[0].body).toEqual({ identity });
  });

  it("sends with a client id and the visitor token; keeps the text and explains when sending fails", async () => {
    let fail = false;
    const { fn, calls } = fakeFetch({
      "POST /widget/v1/session": () => ({ status: 200, body: session() }),
      "POST /widget/v1/messages": (b) => (fail ? { status: 429, body: null } : { status: 201, body: { id: "m9", from: "visitor", author: null, body: b.body, created_at: "" } }),
    });
    const api = mount({ doc: document, win: window, key: KEY, fetchFn: fn });
    await flush();
    const input = /** @type {HTMLTextAreaElement} */ (document.querySelector("#tz-input"));
    input.value = "Export is broken";
    await api.submit();
    const sent = calls.find((c) => c.url === "/widget/v1/messages");
    expect(sent?.headers.authorization).toBe("Visitor tok-1");
    expect(sent?.body.client_message_id).toMatch(/^[A-Za-z0-9]{8,64}$/);
    expect(document.querySelector(".tz-visitor .tz-body")?.textContent).toBe("Export is broken");
    fail = true;
    input.value = "Again";
    await api.submit();
    expect(input.value).toBe("Again");
    expect(document.querySelector(".tz-status")?.textContent).toMatch(/too quickly/);
    expect(document.querySelectorAll(".tz-visitor")).toHaveLength(1);
  });

  it("an unknown or disabled widget says so instead of a broken chat", async () => {
    const { fn } = fakeFetch({});
    mount({ doc: document, win: window, key: KEY, fetchFn: fn });
    await flush();
    expect(document.querySelector(".tz-status")?.textContent).toBe("Chat is not available right now.");
  });

  it("reset (host sign-out) forgets the token and starts an anonymous session", async () => {
    localStorage.setItem(`tickzy:${KEY}`, "old-token");
    const { fn, calls } = fakeFetch({ "POST /widget/v1/session": () => ({ status: 200, body: session({ visitor_token: "tok-2" }) }) });
    const { win, parent } = framedWin();
    mount({ doc: document, win, key: KEY, fetchFn: fn });
    window.dispatchEvent(new MessageEvent("message", { data: { type: "tickzy:reset" }, source: /** @type {any} */ (parent) }));
    await flush();
    expect(calls[0].headers.authorization).toBeUndefined();
    expect(localStorage.getItem(`tickzy:${KEY}`)).toBe("tok-2");
  });

  it("polls report `seen` only while the chat is open", async () => {
    const { fn, calls } = fakeFetch({
      "POST /widget/v1/session": () => ({ status: 200, body: session() }),
      "GET /widget/v1/messages": () => ({ status: 200, body: { messages: [] } }),
    });
    const { win, parent } = framedWin();
    const api = mount({ doc: document, win, key: KEY, fetchFn: fn });
    window.dispatchEvent(new MessageEvent("message", { data: { type: "tickzy:init", identity: null }, source: /** @type {any} */ (parent) }));
    await flush();
    await api.poll();
    expect(calls.at(-1)?.url).toBe("/widget/v1/messages");
    api.setOpen(true);
    await flush();
    expect(calls.at(-1)?.url).toBe("/widget/v1/messages?seen=1");
  });

  it("asIdentity accepts only the documented shape", () => {
    expect(asIdentity({ user_id: "u", user_hash: "h", email: "e", name: "n", extra: 1 })).toEqual({ user_id: "u", user_hash: "h", email: "e", name: "n" });
    expect(asIdentity({ user_id: 1, user_hash: "h" })).toBeNull();
    expect(asIdentity("x")).toBeNull();
  });
});
