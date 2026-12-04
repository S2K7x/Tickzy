// @ts-check
/**
 * The chat widget UI (T-308b, ADR-043). Runs inside an iframe served from WIDGET_ORIGIN, so it never shares a
 * document, cookies or storage with the host page or the agent app. It talks to the visitor API on its own origin
 * (`/widget/v1/*`) and to the host page only through postMessage with the loader:
 *   loader → frame: tickzy:init {identity|null} · tickzy:reset · tickzy:open · tickzy:close
 *   frame → loader: tickzy:ready · tickzy:resize {open}
 * Messages from anything but the parent window are ignored. All text is rendered with textContent (never HTML).
 */

/** @typedef {{ user_id: string, user_hash: string, email?: string, name?: string }} Identity */
/** @typedef {{ id: string, from: "visitor" | "team", author: string | null, body: string, created_at: string }} Message */
/** @typedef {{ status: number, body: any }} ApiResult */

const POLL_OPEN_MS = 4000;
const POLL_CLOSED_MS = 30000;
const MAX_LENGTH = 5000;

/**
 * @param {{ doc: Document, win: Window, key: string, fetchFn?: typeof fetch, storage?: Storage | null,
 *   pollOpenMs?: number, pollClosedMs?: number }} opts
 */
export function mount(opts) {
  const { doc, win, key } = opts;
  const fetchFn = opts.fetchFn ?? win.fetch.bind(win);
  const storageKey = `tickzy:${key}`;
  const framed = win.parent !== win;
  /** @type {string | null} */
  let token = read();
  let open = !framed; // a standalone page (opened directly) shows the conversation at once
  /** @type {Message[]} */
  let messages = [];
  let unread = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let started = false;
  let generation = 0; // a newer session (identify/reset) makes older responses stale

  function read() {
    try { return opts.storage === undefined ? win.localStorage.getItem(storageKey) : opts.storage?.getItem(storageKey) ?? null; } catch { return null; }
  }
  /** @param {string | null} value */
  function write(value) {
    try {
      const s = opts.storage === undefined ? win.localStorage : opts.storage;
      if (!s) return;
      if (value) s.setItem(storageKey, value); else s.removeItem(storageKey);
    } catch { /* storage blocked: the session lasts as long as the page */ }
  }

  /** @param {string} method @param {string} path @param {unknown} [body] @returns {Promise<ApiResult>} */
  async function api(method, path, body) {
    /** @type {Record<string, string>} */
    const headers = { "tickzy-widget-key": key };
    if (token) headers.authorization = `Visitor ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetchFn(path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), credentials: "omit" });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  // ---- DOM (built once; text only through textContent)
  /** @template {keyof HTMLElementTagNameMap} K @param {K} tag @param {Record<string, string>} [attrs] @param {string} [text] */
  function el(tag, attrs = {}, text) {
    const node = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    if (text !== undefined) node.textContent = text;
    return node;
  }
  const root = el("div", { class: "tz-root" });
  const launcher = el("button", { type: "button", class: "tz-launcher", "aria-expanded": "false", "aria-controls": "tz-panel", "aria-label": "Open chat" });
  launcher.append(el("span", { class: "tz-launcher-icon", "aria-hidden": "true" }, "💬"));
  const badge = el("span", { class: "tz-badge", hidden: "" });
  launcher.append(badge);
  const panel = el("section", { id: "tz-panel", class: "tz-panel", role: "dialog", "aria-labelledby": "tz-title", hidden: "" });
  const header = el("header", { class: "tz-header" });
  const title = el("h1", { id: "tz-title", class: "tz-title" }, "Chat");
  const close = el("button", { type: "button", class: "tz-close", "aria-label": "Close chat" }, "×");
  header.append(title, close);
  const log = el("div", { class: "tz-log", role: "log", "aria-live": "polite", "aria-label": "Conversation", tabindex: "0" });
  const list = el("ol", { class: "tz-list" });
  log.append(list);
  const greeting = el("p", { class: "tz-greeting", hidden: "" });
  const status = el("p", { class: "tz-status", role: "status" });
  const form = el("form", { class: "tz-form" });
  const label = el("label", { for: "tz-input", class: "tz-sr" }, "Message");
  const input = el("textarea", { id: "tz-input", class: "tz-input", rows: "2", maxlength: String(MAX_LENGTH), placeholder: "Write a message…" });
  const send = el("button", { type: "submit", class: "tz-send" }, "Send");
  form.append(label, input, send);
  panel.append(header, greeting, log, status, form);
  root.append(panel, launcher);
  doc.body.append(root);
  if (!framed) {
    root.classList.add("tz-standalone");
    launcher.hidden = true;
  }

  function render() {
    list.replaceChildren(...messages.map((m) => {
      const item = el("li", { class: `tz-msg tz-${m.from}${m.id.startsWith("pending:") ? " tz-pending" : ""}` });
      const who = m.from === "team" ? m.author ?? "Support" : "You";
      item.append(el("span", { class: "tz-who" }, who), el("span", { class: "tz-body" }, m.body));
      if (m.id.startsWith("pending:")) item.append(el("span", { class: "tz-meta" }, "Sending…"));
      return item;
    }));
    log.scrollTop = log.scrollHeight;
    badge.hidden = open || unread === 0;
    badge.textContent = unread > 9 ? "9+" : String(unread);
    launcher.setAttribute("aria-label", unread && !open ? `Open chat, ${unread} new message${unread === 1 ? "" : "s"}` : "Open chat");
  }

  /** @param {Message[]} incoming */
  function merge(incoming) {
    const known = new Set(messages.map((m) => m.id));
    const fresh = incoming.filter((m) => !known.has(m.id));
    if (!fresh.length) return;
    messages = [...messages.filter((m) => !m.id.startsWith("pending:")), ...fresh, ...messages.filter((m) => m.id.startsWith("pending:"))];
    if (!open) unread += fresh.filter((m) => m.from === "team").length;
    render();
  }
  const lastId = () => [...messages].reverse().find((m) => !m.id.startsWith("pending:"))?.id;

  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void poll(), open ? opts.pollOpenMs ?? POLL_OPEN_MS : opts.pollClosedMs ?? POLL_CLOSED_MS);
  }
  async function poll() {
    const g = generation;
    try {
      if (token && !doc.hidden) {
        const after = lastId();
        // `seen` while the chat is open and the page visible: the server then emails nothing for these replies (T-308c).
        const query = [after ? `after=${encodeURIComponent(after)}` : "", open ? "seen=1" : ""].filter(Boolean).join("&");
        const res = await api("GET", `/widget/v1/messages${query ? `?${query}` : ""}`);
        if (g !== generation) return;
        if (res.status === 200) merge(res.body.messages);
        else if (res.status === 401) { token = null; write(null); }
      }
    } catch { /* offline: try again later */ }
    if (g === generation) schedule();
  }

  /** @param {Identity | null} identity */
  async function start(identity) {
    const g = ++generation;
    started = true;
    try {
      const res = await api("POST", "/widget/v1/session", identity ? { identity } : {});
      if (g !== generation) return;
      if (res.status !== 200) {
        status.textContent = res.status === 404 ? "Chat is not available right now." : "Chat could not start. Please try again later.";
        return;
      }
      if (res.body.visitor_token) { token = res.body.visitor_token; write(token); }
      title.textContent = res.body.widget.name;
      greeting.textContent = res.body.widget.greeting;
      greeting.hidden = !res.body.widget.greeting;
      messages = res.body.messages;
      unread = 0;
      status.textContent = "";
      render();
      schedule();
    } catch {
      if (g === generation) status.textContent = "You appear to be offline. Messages will load when you reconnect.";
    }
  }

  /** @param {boolean} value @param {boolean} [initial] never move focus or resize on load (it would steal focus from the host page) */
  function setOpen(value, initial = false) {
    open = value;
    panel.hidden = !open;
    launcher.setAttribute("aria-expanded", String(open));
    launcher.hidden = open || !framed;
    if (open) unread = 0;
    if (framed && !initial) win.parent.postMessage({ type: "tickzy:resize", open }, "*");
    render();
    if (initial) return;
    if (open) { input.focus(); void poll(); } else if (framed) launcher.focus();
  }

  async function submit() {
    const body = input.value.trim();
    if (!body || !started) return;
    if (!token) await start(null);
    const clientId = (win.crypto.randomUUID?.() ?? `${Date.now()}${Math.random()}`).replace(/[^A-Za-z0-9]/g, "").slice(0, 64);
    const pending = { id: `pending:${clientId}`, from: /** @type {const} */ ("visitor"), author: null, body, created_at: new Date().toISOString() };
    messages = [...messages, pending];
    input.value = "";
    status.textContent = "";
    render();
    try {
      const res = await api("POST", "/widget/v1/messages", { body, client_message_id: clientId });
      messages = messages.filter((m) => m.id !== pending.id);
      if (res.status === 201) merge([{ id: res.body.id, from: "visitor", author: null, body: res.body.body, created_at: res.body.created_at }]);
      else {
        render();
        input.value = body;
        status.textContent = res.status === 429 ? "You are sending messages too quickly. Wait a moment and try again." : "Your message was not sent. Please try again.";
      }
    } catch {
      messages = messages.filter((m) => m.id !== pending.id);
      render();
      input.value = body;
      status.textContent = "Your message was not sent (you appear to be offline).";
    }
  }

  launcher.addEventListener("click", () => setOpen(true));
  close.addEventListener("click", () => setOpen(false));
  form.addEventListener("submit", (e) => { e.preventDefault(); void submit(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void submit(); }
  });
  doc.addEventListener("keydown", (e) => { if (e.key === "Escape" && open && framed) setOpen(false); });

  win.addEventListener("message", (e) => {
    // Only the embedding page's loader may drive the widget. frame-ancestors guarantees that page is an allowed origin.
    if (!framed || e.source !== win.parent) return;
    const data = /** @type {{ type?: unknown, identity?: unknown }} */ (e.data ?? {});
    if (data.type === "tickzy:init") void start(asIdentity(data.identity));
    else if (data.type === "tickzy:reset") { token = null; write(null); messages = []; void start(null); }
    else if (data.type === "tickzy:open") setOpen(true);
    else if (data.type === "tickzy:close") setOpen(false);
  });

  if (framed) win.parent.postMessage({ type: "tickzy:ready" }, "*");
  else void start(null);
  setOpen(open, true);
  return { start, setOpen, submit, poll };
}

/** @param {unknown} v @returns {Identity | null} */
export function asIdentity(v) {
  if (!v || typeof v !== "object") return null;
  const o = /** @type {Record<string, unknown>} */ (v);
  if (typeof o.user_id !== "string" || typeof o.user_hash !== "string") return null;
  /** @type {Identity} */
  const id = { user_id: o.user_id, user_hash: o.user_hash };
  if (typeof o.email === "string") id.email = o.email;
  if (typeof o.name === "string") id.name = o.name;
  return id;
}

const key = typeof document !== "undefined" ? document.body?.dataset.tickzyKey : undefined;
if (key) mount({ doc: document, win: window, key });
