// @ts-check
/**
 * Tickzy chat widget loader, version 1 (T-308b, ADR-043). Customers embed it with a fixed Subresource Integrity hash,
 * so this file never changes once released: a new behaviour ships as loader.v2.js. It only adds one iframe (served from
 * the widget origin, which refuses to render on sites that are not in the widget's allowed list) and relays the
 * identity the host page's backend signed. Nothing of the host page is read; no cookies are used.
 *
 *   <script>window.tickzySettings = { identity: { user_id, user_hash, email, name } };</script>   (optional)
 *   <script src="https://WIDGET_ORIGIN/widget/loader.v1.js" data-tickzy-key="wk_…" integrity="sha384-…" crossorigin="anonymous" async></script>
 *   window.Tickzy.identify({...}) after sign-in · window.Tickzy.reset() on sign-out · Tickzy.open() / Tickzy.close()
 */
(function () {
  const script = document.currentScript;
  if (!(script instanceof HTMLScriptElement)) return;
  const key = script.getAttribute("data-tickzy-key") ?? "";
  if (!/^wk_[a-z2-7]{26}$/.test(key) || /** @type {any} */ (window).Tickzy) return;
  const origin = new URL(script.src).origin;
  const frame = document.createElement("iframe");
  frame.src = `${origin}/widget/frame?key=${key}`;
  frame.title = "Chat with us";
  frame.setAttribute("referrerpolicy", "no-referrer");
  /** @param {boolean} open */
  function size(open) {
    const s = frame.style;
    s.position = "fixed";
    s.right = "0";
    s.bottom = "0";
    s.border = "0";
    s.zIndex = "2147483000";
    s.colorScheme = "normal"; // keeps the frame background transparent whatever the host page's color-scheme
    s.background = "transparent";
    // Phones: the open chat takes the whole screen; larger screens: a panel in the corner.
    const small = window.matchMedia("(max-width: 480px)").matches;
    s.width = open ? (small ? "100vw" : "min(420px, 100vw)") : "96px";
    s.height = open ? (small ? "100dvh" : "min(680px, 100dvh)") : "96px";
    s.maxHeight = "100vh";
  }
  size(false);
  const settings = /** @type {any} */ (window).tickzySettings;
  /** @type {unknown} */
  let identity = settings && typeof settings === "object" ? settings.identity ?? null : null;
  let ready = false;
  /** @param {Record<string, unknown>} msg */
  const post = (msg) => { if (ready) frame.contentWindow?.postMessage(msg, origin); };
  window.addEventListener("message", (e) => {
    if (e.source !== frame.contentWindow || e.origin !== origin || !e.data || typeof e.data !== "object") return;
    if (e.data.type === "tickzy:ready") {
      ready = true;
      post({ type: "tickzy:init", identity });
    } else if (e.data.type === "tickzy:resize") size(e.data.open === true);
  });
  /** @type {any} */ (window).Tickzy = {
    /** @param {unknown} id */
    identify(id) { identity = id ?? null; post({ type: "tickzy:init", identity }); },
    reset() { identity = null; post({ type: "tickzy:reset" }); },
    open() { post({ type: "tickzy:open" }); },
    close() { post({ type: "tickzy:close" }); },
  };
  const attach = () => document.body.appendChild(frame);
  if (document.body) attach(); else document.addEventListener("DOMContentLoaded", attach);
})();
