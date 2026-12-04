# Operating the chat widget (T-308, ADR-043)

The widget runs inside customers' products, so it is served from its **own origin**, never from the app's.

## Set up
1. Pick a widget host on a **separate registrable domain** from the app (e.g. app on `app.tickzy.com`, widget on
   `tickzy-widget.com`), like the files domain (ADR-036). Point DNS at the API servers and terminate TLS for it.
2. Set `WIDGET_ORIGIN=https://<widget host>` on the API servers. The server refuses to start if it equals the app's
   host or the files host, or is not https in production.
3. `TOKEN_ENCRYPTION_KEYS` must be set (each widget's identity secret is stored in the vault, ADR-038).
4. Deploy `apps/widget/src` next to `apps/server`: the server reads `loader.v1.js`, `frame.js` and `frame.css` from
   there at startup (plain files, no build step).

With `WIDGET_ORIGIN` set, the widget host answers only `/widget/*` (frame, loader, visitor API) and the app/API hosts
no longer answer `/widget/*`.

## What customers do (Settings › Chat widget)
- Create the widget, list the websites allowed to show it (exact origins), paste the snippet (loader pinned with SRI).
- Sign their users' IDs on their server: `user_hash = hex(HMAC-SHA256(secret, user_id))`, then
  `Tickzy.identify({ user_id, user_hash, email, name })` after sign-in and `Tickzy.reset()` on sign-out.
- If their site has a CSP, allow the widget origin in `script-src` and `frame-src`.

## Reply emails (T-308c)
A team reply the visitor has not seen (chat not open and visible) for `WIDGET_EMAIL_DELAY_SECONDS` (default 300) is
emailed through the operator's email transport (`EMAIL_TRANSPORT=postmark` in production) — only to the address the
customer's backend vouched for in a signed session; anonymous visitors are never emailed. Several replies → one email.
Replies to that email are not received yet (T-308d). Each email has an unsubscribe link (one click asks, a button confirms).

## Rules for changing the widget
- **Never change `loader.v1.js` after release**: customers pinned its hash. New loader behaviour ships as
  `loader.v2.js` (and Settings shows the new snippet); keep serving v1.
- `frame.js`/`frame.css` can change freely (same-origin to the frame, not pinned).
- The frame's CSP allows only `'self'`; never add inline scripts/styles or third-party assets.

## Limits (per minute)
Global per-IP limit; per widget key 3,000 session starts + sends; new sessions 30 per IP; sends 20 and polls 60 per
visitor. A widget can be disabled in Settings (it then shows "not available").
