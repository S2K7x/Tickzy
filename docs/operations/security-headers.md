# Security headers in production (T-110, ADR-029)

The API sets its own headers (`apps/server/src/http/security-headers.ts`) — nothing to configure, except that HSTS is
only sent when `COOKIE_SECURE=true` (required in production).

The **web app** is served by the server itself in production (`WEB_DIR`, ADR-065) with the headers of
`packages/shared/src/web-security.ts`; `scripts/smoke.mjs` compares them after every deployment. Anything else that
ever serves it (a CDN, a proxy) must send exactly the same:

| Header | Value |
|---|---|
| `Content-Security-Policy` | `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: <FILES_ORIGIN>; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'` |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `X-Frame-Options` | `DENY` |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=(), payment=()` |
| `Cross-Origin-Opener-Policy` | `same-origin` |
| `Strict-Transport-Security` | `max-age=63072000; includeSubDomains` (https only) |

The app and the API must be served from the **same origin** (`/v1` routed to the API), because the policy allows
`connect-src 'self'` only (REST and the `/v1/realtime` WebSocket).

**Verify after every deploy:**
```bash
curl -sI https://app.example.com/ | grep -iE 'content-security-policy|x-frame-options|nosniff|strict-transport'
```
and run `node apps/web/scripts/e2e-csp.cjs` against the deployment (no violations, no third-party requests).

## Files origin (attachments, ADR-036)
- The web app's `img-src` must list the server's `FILES_ORIGIN` exactly (no wildcard): set `TICKZY_FILES_ORIGIN` when building/previewing, and send the same value from production hosting. Without it, inline email images are blocked by the CSP (downloads still work).
- `FILES_ORIGIN` should be on a **different registrable domain** from the app (e.g. `files.tickzy-usercontent.com`), served by the API process; it answers only `/files/…` and sets its own headers (sandbox CSP, `nosniff`, forced downloads).

