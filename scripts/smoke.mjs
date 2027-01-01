/* global console, process, fetch, URL, AbortSignal, setTimeout */
// Checks a running deployment from the outside (ADR-065): node scripts/smoke.mjs https://app.example.com
//   RELEASE        the release that must answer (git commit)      WIDGET_ORIGIN / FILES_ORIGIN  also checked when set
// Changes nothing, needs no account. Exit code 1 when something is wrong.
import { webSecurityHeaders } from "../packages/shared/src/web-security.ts";

const origin = new URL(process.argv[2] ?? "").origin;
const { RELEASE, WIDGET_ORIGIN, FILES_ORIGIN } = process.env;
let failed = 0;
const check = (ok, label, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${label}${ok || !detail ? "" : ` (${detail})`}`); if (!ok) failed++; };
const get = (url, init = {}) => fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000), ...init });
const step = async (label, run) => { try { await run(); } catch (err) { check(false, label, `${err.message}${err.cause ? `: ${err.cause.message ?? err.cause.code}` : ""}`); } };

await step("release", async () => {
  // A release can take a moment to receive traffic.
  let seen;
  for (let i = 0; i < 20; i++) {
    seen = await get(`${origin}/healthz`).then((r) => r.json()).catch((err) => ({ status: err.message }));
    if (seen.status === "ok" && (!RELEASE || seen.release === RELEASE)) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  check(seen.status === "ok" && (!RELEASE || seen.release === RELEASE), `alive, release ${seen.release}`, `expected ${RELEASE}, got ${JSON.stringify(seen)}`);
});
await step("ready", async () => check((await get(`${origin}/readyz`)).status === 200, "ready: database reachable, migrations applied"));
await step("web app", async () => {
  const res = await get(`${origin}/inbox`);
  const html = await res.text();
  check(res.status === 200 && html.includes('<div id="root">'), "the web app answers on a page address");
  const wrong = Object.entries(webSecurityHeaders(FILES_ORIGIN || undefined)).filter(([k, v]) => res.headers.get(k) !== v).map(([k]) => k);
  check(wrong.length === 0, "security headers are exactly the web app's", wrong.join(", "));
  check((res.headers.get("strict-transport-security") ?? "").includes("max-age="), "HSTS is on");
  const script = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
  const js = script ? await get(origin + script) : null;
  check(js?.status === 200 && (js.headers.get("cache-control") ?? "").includes("immutable"), "the app's script loads and is cached");
});
await step("API", async () => {
  const me = await get(`${origin}/v1/auth/session`);
  check(me.status === 401 && (await me.json()).error.code === "unauthenticated", "the API refuses a request without a session");
  check((await get(`${origin}/v1/me/workspaces`, { headers: { authorization: "Bearer dev_usr_01JD0000000000000000000000" } })).status === 401, "the development sign-in is off");
  check((await get(`${origin}/v1/auth/magic-link`, { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: "{}" })).status === 403, "requests from another site are refused");
  check((await get(`${origin}/ingest/email`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status >= 400, "webhooks need their credentials");
});
if (origin.startsWith("https:") && !new URL(origin).port) {
  await step("http", async () => { const r = await get(origin.replace("https:", "http:")); check([301, 307, 308].includes(r.status), "plain http is redirected", String(r.status)); });
}
if (WIDGET_ORIGIN) await step("widget", async () => {
  const w = new URL(WIDGET_ORIGIN).origin;
  check((await get(`${w}/widget/loader.v1.js`)).status === 200, "the chat widget loads from its own origin");
  check((await get(`${w}/v1/auth/session`)).status === 404 && (await get(`${w}/inbox`)).status === 404, "the widget origin serves neither the API nor the app");
});
if (FILES_ORIGIN) await step("files", async () => {
  const f = new URL(FILES_ORIGIN).origin;
  check((await get(`${f}/inbox`)).status === 404 && (await get(`${f}/files/x`)).status >= 400, "the files origin serves only signed links");
});
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
